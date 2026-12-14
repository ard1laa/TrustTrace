// Stage 21 — the demo's display names and sign-in addresses (rebrand command).
// "from" lists the earlier addresses, so the command can run again safely.
export const REBRAND = {
  institutions: {
    alpha: { name: 'TrustTrace University IPTA', acronym: 'TTU-IPTA' },
    beta: { name: 'TrustTrace University IPTS', acronym: 'TTU-IPTS' }
  },
  accounts: [
    { role: 'recruiter', from: ['recruiter@hiring.stage9c-demo.test'], email: 'recruiter@trusttrace.com', name: 'Demo Recruiter', companyName: 'TrustTrace Sdn.Bhd' },
    { role: 'admin', institution: 'alpha', from: ['registrar@alpha.stage9c-demo.test'], email: 'registraripta@trusttrace.com', name: 'Demo Registrar IPTA' },
    { role: 'admin', institution: 'beta', from: ['registraripts@beta.stage9c-demo.test'], email: 'registraripts@trusttrace.com', name: 'Demo Registrar IPTS' },
    { role: 'operator', from: ['operator@stage9c-demo.test'], email: 'operator@trusttrace.com', name: 'TrustTrace Operator' }
  ]
};
