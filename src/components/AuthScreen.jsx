import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  GraduationCap, Briefcase, Building2, LogIn, Sun, Moon, Monitor, Loader2, AlertCircle, Eye, EyeOff,
  ArrowLeft, ArrowRight, Check, ShieldCheck, Upload, FileText, X, BadgeCheck, Info
} from 'lucide-react';
import BrandLogo from './BrandLogo.jsx';
import FieldSelect from './FieldSelect.jsx';
import SocialAuthButtons from './SocialAuthButtons.jsx';
import DeveloperPanel from './DeveloperPanel.jsx';
import { apiJson, getDeveloperToken, readFileAsDataUrl, setDeveloperToken } from '../lib/api.js';
import { classifyEmail } from '../../shared/emailDomains.js';

const APP_VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '2.3.0';
const DEV_TAPS = 7;
const MAX_PROOF_BYTES = 4 * 1024 * 1024;

const THEMES = [
  { id: 'light', label: 'Light', icon: Sun },
  { id: 'dark', label: 'Dark', icon: Moon },
  { id: 'system', label: 'System', icon: Monitor }
];

const ROLES = [
  { id: 'student', label: 'Student', icon: GraduationCap, blurb: 'Collect verified certificates and share your skill profile.' },
  { id: 'recruiter', label: 'Recruiter', icon: Briefcase, blurb: 'Verify candidates instantly. Requires company verification.' },
  { id: 'admin', label: 'University staff', icon: Building2, blurb: 'Issue and approve credentials. Requires staff verification.' }
];

const STEPS = {
  student: ['Account type', 'Your details', 'Your studies'],
  recruiter: ['Account type', 'Your details', 'Company', 'Verification'],
  admin: ['Account type', 'Your details', 'Institution', 'Verification']
};

const EMPTY_FORM = {
  name: '', email: '', password: '', university: '', studentId: '', fieldOfStudy: '',
  companyName: '', jobTitle: '', companyWebsite: '', companyRegId: '', departmentRole: '',
  institutionCategory: '', institutionId: '', institutionRequestName: ''
};

// "My institution is not listed" in the institution dropdown.
const NOT_LISTED = '__not_listed__';

// IPTA/IPTS, then an institution from the registry, or a request for a new one.
function InstitutionFields({ form, set, institutions, loading, label }) {
  const notListed = form.institutionId === NOT_LISTED;
  return (
    <>
      <Field label="Institution category">
        <select required value={form.institutionCategory} onChange={set('institutionCategory')} className="linkedin-input">
          <option value="">Choose IPTA or IPTS</option>
          <option value="IPTA">IPTA — public university</option>
          <option value="IPTS">IPTS — private university or college</option>
        </select>
      </Field>
      <Field label={label}>
        <select
          required
          disabled={!form.institutionCategory || loading}
          value={form.institutionId}
          onChange={set('institutionId')}
          className="linkedin-input"
        >
          <option value="">{loading ? 'Loading…' : form.institutionCategory ? 'Choose your institution' : 'Choose a category first'}</option>
          {institutions.map((i) => (
            <option key={i.id} value={i.id}>
              {i.name}
            </option>
          ))}
          {form.institutionCategory && <option value={NOT_LISTED}>My institution is not listed</option>}
        </select>
      </Field>
      {notListed && (
        <Field label="Institution name" hint="We'll send a request to the TrustTrace Platform Operator. Your account works while it is reviewed.">
          <input required placeholder="Full official name" value={form.institutionRequestName} onChange={set('institutionRequestName')} className="linkedin-input" />
        </Field>
      )}
    </>
  );
}

// The label wraps its input so screen readers (and tests) associate them.
function Field({ label, hint, children }) {
  return (
    <div>
      <label className="block">
        <span className="block text-xs font-semibold mb-1">{label}</span>
        {children}
      </label>
      {hint && <p className="mt-1 text-[11px] text-[#666666] dark:text-[#8B949E]">{hint}</p>}
    </div>
  );
}

function Stepper({ steps, current }) {
  return (
    <ol className="flex items-center gap-1.5" aria-label="Progress">
      {steps.map((label, i) => (
        <li key={label} className="flex-1 min-w-0" aria-current={i === current ? 'step' : undefined}>
          <div className={`h-1 rounded-full transition-colors duration-300 ${i <= current ? 'bg-[#0A66C2] dark:bg-[#58A6FF]' : 'bg-[#E0DFDC] dark:bg-[#30363D]'}`} />
          <p className={`mt-1.5 text-[10px] font-semibold truncate ${i === current ? 'text-[#0A66C2] dark:text-[#58A6FF]' : 'text-[#666666] dark:text-[#8B949E]'}`}>{label}</p>
        </li>
      ))}
    </ol>
  );
}

function ProofDrop({ proof, onChange, onError }) {
  const input = useRef(null);
  const pick = async (file) => {
    if (!file) return;
    if (!/^(image\/(png|jpe?g|webp)|application\/pdf)$/.test(file.type)) return onError('Upload a PNG, JPG, WebP or PDF.');
    if (file.size > MAX_PROOF_BYTES) return onError('That file is larger than 4 MB.');
    onChange({ dataUrl: await readFileAsDataUrl(file), fileName: file.name, sizeKB: Math.round(file.size / 1024), isImage: file.type.startsWith('image/') });
  };
  if (proof) {
    return (
      <div className="flex items-center gap-3 p-2.5 rounded-xl border border-[#E0DFDC] dark:border-[#30363D] bg-[#F4F2EE]/60 dark:bg-[#0D1117]">
        {proof.isImage ? (
          <img src={proof.dataUrl} alt="" className="w-14 h-10 object-cover rounded-md border border-[#E0DFDC] dark:border-[#30363D]" />
        ) : (
          <span className="w-14 h-10 rounded-md bg-white dark:bg-[#1B1F23] flex items-center justify-center"><FileText className="w-5 h-5 text-[#0A66C2]" /></span>
        )}
        <div className="min-w-0 flex-1">
          <p className="text-xs font-semibold truncate">{proof.fileName}</p>
          <p className="text-[11px] text-[#666666] dark:text-[#8B949E]">{proof.sizeKB} KB</p>
        </div>
        <button type="button" onClick={() => onChange(null)} className="p-1.5 rounded-full hover:bg-black/5 dark:hover:bg-white/5 text-[#666666]" aria-label="Remove document">
          <X className="w-4 h-4" />
        </button>
      </div>
    );
  }
  return (
    <button
      type="button"
      onClick={() => input.current?.click()}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => (e.preventDefault(), pick(e.dataTransfer.files?.[0]))}
      className="w-full border-2 border-dashed border-[#0A66C2]/35 hover:border-[#0A66C2] rounded-xl p-5 text-center bg-[#F4F2EE]/40 dark:bg-[#0D1117]/60 transition-colors"
    >
      <Upload className="w-5 h-5 text-[#0A66C2] mx-auto mb-1.5" />
      <span className="block text-xs font-semibold">Upload staff or corporate ID</span>
      <span className="block text-[11px] text-[#666666] dark:text-[#8B949E] mt-0.5">PNG, JPG or PDF · up to 4 MB</span>
      <input ref={input} type="file" accept="image/png,image/jpeg,image/webp,application/pdf" className="hidden" onChange={(e) => (pick(e.target.files?.[0]), (e.target.value = ''))} />
    </button>
  );
}

export default function AuthScreen({ authRoute = '/login', setAuthRoute, themeMode, setThemeMode, customLogoUrl, isDark, onAuthSuccess }) {
  const isRegister = authRoute === '/register';
  const [role, setRole] = useState('student');
  const [step, setStep] = useState(0);
  const [form, setForm] = useState(EMPTY_FORM);
  const [proof, setProof] = useState(null);
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState('');
  const [error, setError] = useState('');
  const [providers, setProviders] = useState(null);
  const [devOpen, setDevOpen] = useState(Boolean(getDeveloperToken()));
  // A Google identity waiting for the rest of sign-up: { provider, idToken, profile }.
  const [pendingSocial, setPendingSocial] = useState(null);
  const [notice, setNotice] = useState('');
  const taps = useRef({ count: 0, last: 0 });

  useEffect(() => {
    apiJson('/api/auth/providers').then(setProviders).catch(() => setProviders({ google: { enabled: false } }));
  }, []);

  useEffect(() => {
    setStep(0);
    setError('');
    if (!isRegister) setPendingSocial(null);
  }, [isRegister]);

  const steps = STEPS[role];
  const isLastStep = step === steps.length - 1;
  const emailInfo = classifyEmail(form.email, role);
  const needsProof = role !== 'student' && !emailInfo.institutional;

  const set = (key) => (e) =>
    setForm((f) => {
      const value = e?.target ? e.target.value : e;
      // A new category clears the institution chosen from the previous list.
      return key === 'institutionCategory' ? { ...f, institutionCategory: value, institutionId: '', institutionRequestName: '' } : { ...f, [key]: value };
    });

  // Approved institutions for the chosen category (the registry is public).
  const [institutions, setInstitutions] = useState([]);
  const [institutionsLoading, setInstitutionsLoading] = useState(false);
  useEffect(() => {
    if (!form.institutionCategory) return setInstitutions([]);
    let cancelled = false;
    setInstitutionsLoading(true);
    apiJson(`/api/institutions?category=${form.institutionCategory}`)
      .then((d) => !cancelled && setInstitutions(d.institutions || []))
      .catch(() => !cancelled && setInstitutions([]))
      .finally(() => !cancelled && setInstitutionsLoading(false));
    return () => {
      cancelled = true;
    };
  }, [form.institutionCategory]);
  const institutionProblem = () => {
    if (!form.institutionCategory) return 'Choose IPTA or IPTS.';
    if (!form.institutionId) return 'Choose your institution.';
    if (form.institutionId === NOT_LISTED && form.institutionRequestName.trim().length < 3) return 'Enter the full name of your institution.';
    return '';
  };

  const finishAuth = (data) => {
    // An email that already has credentials waiting must be confirmed first (no session yet).
    if (data.verificationRequired) {
      setVerifySent(data.message);
      return;
    }
    if (data.developerToken) setDeveloperToken(data.developerToken);
    onAuthSuccess(data.user, data.token, data.message);
  };

  // Emailed claim link: /#claimEmail=…&claimToken=… (older emails used ?…) —
  // read once, then removed from the address bar so the token doesn't stay in
  // the browser history. A fragment is never sent to servers or in Referer headers.
  const [claim] = useState(() => {
    try {
      const hash = new URLSearchParams(window.location.hash.replace(/^#/, ''));
      const q = hash.get('claimToken') ? hash : new URLSearchParams(window.location.search);
      const email = q.get('claimEmail');
      const token = q.get('claimToken');
      if (!email || !token) return null;
      window.history.replaceState({}, '', window.location.pathname);
      return { email, token };
    } catch {
      return null;
    }
  });
  const [verifySent, setVerifySent] = useState('');
  // Emailed sign-up confirmation link: /#verifySignup=… — read once and removed
  // from the address bar. Finishing it needs the password chosen at sign-up.
  const [signupToken] = useState(() => {
    try {
      const token = new URLSearchParams(window.location.hash.replace(/^#/, '')).get('verifySignup');
      if (!token) return null;
      window.history.replaceState({}, '', window.location.pathname);
      return token;
    } catch {
      return null;
    }
  });
  const linkFlow = Boolean(claim || signupToken);

  const submitSignupConfirm = async (e) => {
    e.preventDefault();
    setError('');
    if (!form.password) return setError('Enter the password you chose when you signed up.');
    setLoading('form');
    try {
      const data = await apiJson('/api/auth/register/confirm', { method: 'POST', body: { token: signupToken, password: form.password } });
      finishAuth(data);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading('');
    }
  };

  const submitClaim = async (e) => {
    e.preventDefault();
    setError('');
    if (!form.name.trim()) return setError('Enter your full name.');
    if (form.password.length < 8) return setError('Password must be at least 8 characters.');
    setLoading('form');
    try {
      const data = await apiJson('/api/auth/claim/verify', {
        method: 'POST',
        body: { email: claim.email, token: claim.token, name: form.name, password: form.password }
      });
      finishAuth(data);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading('');
    }
  };

  // Hidden developer gesture: tap the version label 7 times within 4 seconds.
  const onVersionTap = () => {
    const now = Date.now();
    taps.current = { count: now - taps.current.last < 1500 ? taps.current.count + 1 : 1, last: now };
    if (taps.current.count >= DEV_TAPS) {
      taps.current.count = 0;
      setDevOpen(true);
    }
  };

  const stepError = () => {
    const current = steps[step];
    if (current === 'Your details') {
      if (!form.name.trim()) return 'Enter your full name.';
      if (emailInfo.kind === 'invalid') return 'Enter a valid email address.';
      if (emailInfo.kind === 'disposable') return 'Disposable email addresses are not accepted.';
      if (!pendingSocial && form.password.length < 8) return 'Password must be at least 8 characters.';
    }
    if (current === 'Your studies') {
      if (!form.fieldOfStudy) return 'Choose your programme.';
      const problem = institutionProblem();
      if (problem) return problem;
    }
    if (current === 'Company' && !form.companyName.trim()) return 'Enter your company name.';
    if (current === 'Institution') {
      const problem = institutionProblem();
      if (problem) return problem;
    }
    if (current === 'Verification' && needsProof && !proof) return `Attach your ${role === 'admin' ? 'staff' : 'corporate'} ID to continue.`;
    return '';
  };

  const registrationBody = () => {
    const { institutionCategory, institutionId, institutionRequestName, ...rest } = form;
    const needsInstitution = role === 'student' || role === 'admin';
    const notListed = institutionId === NOT_LISTED;
    return {
      ...rest,
      role,
      ...(needsInstitution
        ? notListed
          ? { institutionRequest: { name: institutionRequestName.trim(), category: institutionCategory }, university: institutionRequestName.trim() }
          : { institutionId, university: institutions.find((i) => i.id === institutionId)?.name || '' }
        : { university: '' }),
      verificationProof: proof ? { dataUrl: proof.dataUrl, fileName: proof.fileName } : undefined
    };
  };

  const submit = async (e) => {
    e.preventDefault();
    setError('');
    if (isRegister) {
      const problem = stepError();
      if (problem) return setError(problem);
      if (!isLastStep) return setStep((s) => s + 1);
    }
    if (isRegister && pendingSocial) return completeSocialSignup(pendingSocial.provider, pendingSocial.idToken);
    setLoading('form');
    try {
      const data = await apiJson(isRegister ? '/api/auth/register' : '/api/auth/login', {
        method: 'POST',
        body: isRegister ? registrationBody() : { email: form.email, password: form.password }
      });
      finishAuth(data);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading('');
    }
  };

  // Finish sign-up with a Google identity and the wizard's answers.
  const completeSocialSignup = async (provider, idToken) => {
    setLoading(provider);
    setError('');
    try {
      const data = await apiJson(`/api/auth/oauth/${provider}`, {
        method: 'POST',
        body: { ...registrationBody(), password: undefined, idToken, signup: true }
      });
      finishAuth(data);
    } catch (err) {
      const label = 'Google';
      setError(
        /expired/i.test(err.message)
          ? `Your ${label} sign-in timed out while you filled in the form. Go back to the first step and choose ${label} again — your answers are kept.`
          : err.message
      );
    } finally {
      setLoading('');
    }
  };

  const handleProviderToken = useCallback(
    async (provider, idToken, extra = {}) => {
      const label = 'Google';
      setError('');
      setNotice('');
      // Re-authenticating after a timeout on the last step: finish straight away.
      if (isRegister && pendingSocial && isLastStep) return completeSocialSignup(provider, idToken);
      setLoading(provider);
      try {
        const data = await apiJson(`/api/auth/oauth/${provider}`, { method: 'POST', body: { idToken, name: extra.name || '' } });
        if (data.needsOnboarding) {
          // New to TrustTrace: choose an account type and finish the profile.
          setPendingSocial({ provider, idToken, profile: data.profile });
          setForm((f) => ({ ...f, email: data.profile.email, name: f.name || data.profile.name || extra.name || '', password: '' }));
          setAuthRoute('/register');
          setStep(0);
          setNotice(`Signing up with ${label} as ${data.profile.email}. Choose your account type, then complete your details.`);
          return;
        }
        finishAuth(data);
      } catch (err) {
        if (err.data?.code === 'LINK_REQUIRED') {
          setForm((f) => ({ ...f, email: err.data.email || f.email, password: '' }));
          setAuthRoute('/login');
        }
        setError(err.message);
      } finally {
        setLoading('');
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [role, form, proof, onAuthSuccess, setAuthRoute, isRegister, pendingSocial, isLastStep]
  );

  // Fills the form with the demo account, then signs in with the developer token.
  const pickDemo = async (account) => {
    setForm((f) => ({ ...f, email: account.email, password: '' }));
    setLoading(account.id);
    setError('');
    try {
      finishAuth(await apiJson('/api/auth/demo-login', { method: 'POST', body: { userId: account.id } }));
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading('');
    }
  };

  const goto = (route) => {
    setError('');
    setAuthRoute(route);
  };

  const passwordField = (
    <Field label="Password" hint={isRegister ? 'At least 8 characters.' : undefined}>
      <div className="relative">
        <input
          type={showPassword ? 'text' : 'password'}
          required
          minLength={isRegister ? 8 : undefined}
          autoComplete={isRegister ? 'new-password' : 'current-password'}
          placeholder="••••••••"
          value={form.password}
          onChange={set('password')}
          className="linkedin-input pr-10"
        />
        <button
          type="button"
          onClick={() => setShowPassword((v) => !v)}
          className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-[#666666] dark:text-[#8B949E]"
          aria-label={showPassword ? 'Hide password' : 'Show password'}
        >
          {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
        </button>
      </div>
    </Field>
  );

  const emailLabel = !isRegister ? 'Email' : role === 'recruiter' ? 'Work email' : role === 'admin' ? 'University email' : 'Email';

  const renderStep = () => {
    switch (steps[step]) {
      case 'Account type':
        return (
          <div className="space-y-2" role="radiogroup" aria-label="Account type">
            {ROLES.map(({ id, label, icon: Icon, blurb }) => (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={role === id}
                onClick={() => setRole(id)}
                className={`w-full p-3.5 rounded-xl border text-left flex items-center gap-3 transition-all ${
                  role === id ? 'border-[#0A66C2] dark:border-[#58A6FF] bg-[#EBF3FB]/70 dark:bg-[#0A66C2]/10 ring-1 ring-[#0A66C2]/30' : 'border-[#E0DFDC] dark:border-[#30363D] hover:border-[#0A66C2]/50'
                }`}
              >
                <span className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${role === id ? 'bg-[#0A66C2] text-white' : 'bg-[#F4F2EE] dark:bg-[#0D1117] text-[#666666] dark:text-[#8B949E]'}`}>
                  <Icon className="w-5 h-5" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-bold">{label}</span>
                  <span className="block text-[11px] text-[#666666] dark:text-[#8B949E] leading-snug">{blurb}</span>
                </span>
                {role === id && <Check className="w-4 h-4 text-[#0A66C2] dark:text-[#58A6FF] shrink-0" />}
              </button>
            ))}
          </div>
        );
      case 'Your details':
        return (
          <div className="space-y-3">
            <Field label="Full name">
              <input required autoComplete="name" placeholder="As shown on your certificates" value={form.name} onChange={set('name')} className="linkedin-input" />
            </Field>
            <Field
              label={emailLabel}
              hint={
                role !== 'student' && form.email.includes('@') && emailInfo.kind !== 'invalid'
                  ? emailInfo.institutional
                    ? `✓ ${emailInfo.domain} looks like a ${role === 'admin' ? 'university' : 'company'} domain.`
                    : `${emailInfo.domain} is a ${emailInfo.kind === 'disposable' ? 'disposable' : 'personal'} address — you'll need to upload an ID next.`
                  : undefined
              }
            >
              <input
                type="email"
                required
                autoComplete="email"
                readOnly={Boolean(pendingSocial)}
                placeholder={role === 'recruiter' ? 'you@company.com' : role === 'admin' ? 'you@university.edu' : 'you@student.university.edu'}
                value={form.email}
                onChange={set('email')}
                className={`linkedin-input ${pendingSocial ? 'bg-[#F4F2EE] dark:bg-[#161B22] text-[#666666] dark:text-[#8B949E]' : ''}`}
              />
            </Field>
            {pendingSocial ? (
              <p className="text-[11px] text-[#666666] dark:text-[#8B949E] flex gap-1.5">
                <BadgeCheck className="w-3.5 h-3.5 shrink-0 mt-px text-emerald-600" />
                Verified by Google — no password needed. You can add one later in your profile.
              </p>
            ) : (
              passwordField
            )}
          </div>
        );
      case 'Your studies':
        return (
          <div className="space-y-3">
            <FieldSelect value={form.fieldOfStudy} onChange={set('fieldOfStudy')} required label="Programme" />
            <InstitutionFields form={form} set={set} institutions={institutions} loading={institutionsLoading} label="University" />
            <Field label="Student ID" hint="Optional — included on credentials issued to you.">
              <input placeholder="e.g. A21EC0001" value={form.studentId} onChange={set('studentId')} className="linkedin-input font-mono" />
            </Field>
          </div>
        );
      case 'Company':
        return (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="sm:col-span-2">
              <Field label="Company">
                <input required placeholder="Company name" value={form.companyName} onChange={set('companyName')} className="linkedin-input" />
              </Field>
            </div>
            <Field label="Job title">
              <input placeholder="Talent Acquisition" value={form.jobTitle} onChange={set('jobTitle')} className="linkedin-input" />
            </Field>
            <Field label="Company website">
              <input type="url" placeholder="https://" value={form.companyWebsite} onChange={set('companyWebsite')} className="linkedin-input" />
            </Field>
            <div className="sm:col-span-2">
              <Field label="Company registration no." hint="Optional — helps the registrar verify you faster.">
                <input placeholder="e.g. 202301012345" value={form.companyRegId} onChange={set('companyRegId')} className="linkedin-input font-mono" />
              </Field>
            </div>
          </div>
        );
      case 'Institution':
        return (
          <div className="space-y-3">
            <InstitutionFields form={form} set={set} institutions={institutions} loading={institutionsLoading} label="Institution" />
            <Field label="Department or role">
              <input placeholder="Office of the Registrar" value={form.departmentRole} onChange={set('departmentRole')} className="linkedin-input" />
            </Field>
          </div>
        );
      case 'Verification':
        return (
          <div className="space-y-3">
            <div className={`p-3 rounded-xl flex gap-2.5 text-xs ${emailInfo.institutional ? 'bg-emerald-500/10 text-emerald-800 dark:text-emerald-300' : 'bg-amber-500/10 text-amber-900 dark:text-amber-200'}`}>
              {emailInfo.institutional ? <BadgeCheck className="w-4 h-4 shrink-0 mt-px" /> : <Info className="w-4 h-4 shrink-0 mt-px" />}
              <span>
                {emailInfo.institutional
                  ? <>Your {role === 'admin' ? 'university' : 'company'} email <b>{emailInfo.domain}</b> counts as proof. An ID is optional but speeds up approval.</>
                  : <><b>{emailInfo.domain}</b> is a personal address, so we need your {role === 'admin' ? 'staff' : 'corporate'} ID.</>}
              </span>
            </div>
            <ProofDrop proof={proof} onChange={setProof} onError={setError} />
            <p className="text-[11px] text-[#666666] dark:text-[#8B949E] flex gap-1.5 leading-snug">
              <ShieldCheck className="w-3.5 h-3.5 shrink-0 mt-px text-[#0A66C2]" />
              Your account stays pending until a registrar approves it. The document is only seen by reviewers and deleted after approval.
            </p>
          </div>
        );
      default:
        return null;
    }
  };

  return (
    <div className="min-h-[100dvh] flex flex-col bg-[#F4F2EE] dark:bg-[#0D1117] text-[#191919] dark:text-[#E6EDF3]">
      <header className="bg-white/90 dark:bg-[#1B1F23]/90 backdrop-blur border-b border-[#E0DFDC] dark:border-[#30363D] sticky top-0 z-10">
        <div className="max-w-6xl mx-auto px-4 h-16 flex items-center justify-between gap-3">
          <BrandLogo size="md" showText customLogoUrl={customLogoUrl} />
          <div className="flex items-center bg-[#F4F2EE] dark:bg-[#0D1117] p-0.5 rounded-full border border-[#E0DFDC] dark:border-[#30363D]" role="group" aria-label="Theme">
            {THEMES.map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                onClick={() => setThemeMode(id)}
                aria-pressed={themeMode === id}
                className={`flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-medium transition-all ${
                  themeMode === id ? 'bg-white dark:bg-[#1B1F23] text-[#0A66C2] dark:text-[#58A6FF] shadow-sm' : 'text-[#666666] dark:text-[#8B949E]'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">{label}</span>
              </button>
            ))}
          </div>
        </div>
      </header>

      <main className="flex-1 flex items-start sm:items-center justify-center px-4 py-8 sm:py-12">
        <div className="w-full max-w-[420px] space-y-4 animate-scale-in">
          <div className="text-center space-y-1.5 pb-1">
            <h1 className="text-[26px] leading-tight font-bold tracking-tight">{linkFlow ? 'Confirm your email' : isRegister ? 'Create your account' : 'Welcome back'}</h1>
            <p className="text-sm text-[#666666] dark:text-[#8B949E]">
              {claim ? 'Confirm this address is yours to claim your credentials.' : signupToken ? 'One last step to finish creating your account.' : isRegister ? 'Verified credentials, mapped to the skills that matter.' : 'Sign in to your wallet or portal.'}
            </p>
          </div>

          <div className="linkedin-card p-5 sm:p-7 space-y-5">
            {isRegister && !linkFlow && <Stepper steps={steps} current={step} />}

            {error && (
              <div role="alert" className="p-3 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800/60 text-red-700 dark:text-red-300 text-xs flex gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 mt-px" />
                <span>{error}</span>
              </div>
            )}

            {notice && isRegister && pendingSocial && (
              <div role="status" className="p-3 rounded-xl bg-[#EBF3FB] dark:bg-[#0A66C2]/15 border border-[#0A66C2]/25 text-xs flex gap-2 items-start">
                <BadgeCheck className="w-4 h-4 shrink-0 mt-px text-[#0A66C2] dark:text-[#58A6FF]" />
                <span className="flex-1">{notice}</span>
                <button
                  type="button"
                  onClick={() => (setPendingSocial(null), setNotice(''), setForm((f) => ({ ...f, email: '' })))}
                  className="font-semibold text-[#0A66C2] dark:text-[#58A6FF] hover:underline shrink-0"
                >
                  Use email instead
                </button>
              </div>
            )}

            {verifySent && !linkFlow && (
              <div role="status" className="p-3 rounded-xl bg-[#EBF3FB] dark:bg-[#0A66C2]/15 border border-[#0A66C2]/25 text-xs flex gap-2 items-start">
                <BadgeCheck className="w-4 h-4 shrink-0 mt-px text-[#0A66C2] dark:text-[#58A6FF]" />
                <span className="flex-1">{verifySent}</span>
              </div>
            )}

            {!isRegister && !linkFlow && (
              <SocialAuthButtons providers={providers} isDark={isDark} disabled={Boolean(loading)} onToken={handleProviderToken} onError={setError} mode="signin" dividerLabel="or sign in with email" />
            )}

            {claim ? (
              <form onSubmit={submitClaim} className="space-y-4" noValidate>
                <div role="status" className="p-3 rounded-xl bg-[#EBF3FB] dark:bg-[#0A66C2]/15 border border-[#0A66C2]/25 text-xs flex gap-2 items-start">
                  <BadgeCheck className="w-4 h-4 shrink-0 mt-px text-[#0A66C2] dark:text-[#58A6FF]" />
                  <span className="flex-1">
                    Credentials have been issued to <b>{claim.email}</b>. Choose your name and password to confirm this address is yours and add them to your wallet.
                  </span>
                </div>
                <Field label="Full name">
                  <input required autoComplete="name" value={form.name} onChange={set('name')} className="linkedin-input" />
                </Field>
                {passwordField}
                <button type="submit" disabled={Boolean(loading)} className="linkedin-btn-primary w-full h-11">
                  {loading === 'form' ? <Loader2 className="w-4 h-4 animate-spin" /> : (<><Check className="w-4 h-4" /> Confirm and create account</>)}
                </button>
              </form>
            ) : signupToken ? (
              <form onSubmit={submitSignupConfirm} className="space-y-4" noValidate>
                <div role="status" className="p-3 rounded-xl bg-[#EBF3FB] dark:bg-[#0A66C2]/15 border border-[#0A66C2]/25 text-xs flex gap-2 items-start">
                  <BadgeCheck className="w-4 h-4 shrink-0 mt-px text-[#0A66C2] dark:text-[#58A6FF]" />
                  <span className="flex-1">Enter the password you chose when you signed up to confirm this email address and finish creating your account.</span>
                </div>
                {passwordField}
                <button type="submit" disabled={Boolean(loading)} className="linkedin-btn-primary w-full h-11">
                  {loading === 'form' ? <Loader2 className="w-4 h-4 animate-spin" /> : (<><Check className="w-4 h-4" /> Confirm and create account</>)}
                </button>
              </form>
            ) : (
            <form onSubmit={submit} className="space-y-4" noValidate={isRegister}>
              {isRegister ? (
                <div key={`${role}-${step}`} className="animate-fade-in">
                  {renderStep()}
                </div>
              ) : (
                <>
                  <Field label="Email">
                    <input type="email" required autoComplete="email" placeholder="you@example.com" value={form.email} onChange={set('email')} className="linkedin-input" />
                  </Field>
                  {passwordField}
                </>
              )}

              <div className="flex gap-2 pt-1">
                {isRegister && step > 0 && (
                  <button type="button" onClick={() => (setError(''), setStep((s) => s - 1))} className="linkedin-btn-neutral h-11 px-4" aria-label="Back">
                    <ArrowLeft className="w-4 h-4" />
                  </button>
                )}
                <button type="submit" disabled={Boolean(loading)} className="linkedin-btn-primary flex-1 h-11">
                  {loading === 'form' ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : !isRegister ? (
                    <>
                      <LogIn className="w-4 h-4" /> Sign in
                    </>
                  ) : isLastStep ? (
                    <>
                      <Check className="w-4 h-4" /> {role === 'student' ? 'Create account' : 'Submit for verification'}
                    </>
                  ) : (
                    <>
                      Continue <ArrowRight className="w-4 h-4" />
                    </>
                  )}
                </button>
              </div>
            </form>
            )}

            {isRegister && !linkFlow && step === 0 && (!pendingSocial || /timed out/.test(error)) && (
              <SocialAuthButtons
                providers={providers}
                isDark={isDark}
                disabled={Boolean(loading)}
                onToken={handleProviderToken}
                onError={setError}
                mode="signup"
                dividerLabel="or sign up faster with"
                dividerPosition="top"
              />
            )}

            {!linkFlow && (
            <p className="text-center text-xs text-[#666666] dark:text-[#8B949E]">
              {isRegister ? 'Already on TrustTrace?' : 'New to TrustTrace?'}{' '}
              <button type="button" onClick={() => goto(isRegister ? '/login' : '/register')} className="font-semibold text-[#0A66C2] dark:text-[#58A6FF] hover:underline">
                {isRegister ? 'Sign in' : 'Create an account'}
              </button>
            </p>
            )}
          </div>

          <DeveloperPanel
            open={devOpen}
            onClose={() => setDevOpen(false)}
            keyRequired={providers ? !providers.demoLogin : undefined}
            onPick={pickDemo}
            busyId={loading}
          />

          <p className="text-center">
            <button type="button" onClick={onVersionTap} className="text-[11px] text-[#666666]/70 dark:text-[#8B949E]/70 select-none px-3 py-1 tabular-nums">
              TrustTrace v{APP_VERSION}
            </button>
          </p>
        </div>
      </main>
    </div>
  );
}
