import 'dart:async';
import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import '../services/social_auth.dart';
import '../core/email_domains.dart';
import '../services/api_service.dart';
import '../theme/trusttrace_theme.dart';
import '../widgets/common.dart';
import 'document_camera_screen.dart';

const kAppVersion = '2.3.0';

Future<void> showServerConnectionDialog(BuildContext context, {VoidCallback? onSaved}) async {
  final ctrl = TextEditingController(text: ApiService.apiBaseUrl);
  await showDialog(
    context: context,
    builder: (ctx) => AlertDialog(
      title: const Text('Server connection', style: TextStyle(fontSize: 17, fontWeight: FontWeight.w800)),
      content: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          ValueListenableBuilder<bool>(
            valueListenable: ApiService.serverConnectedNotifier,
            builder: (_, connected, __) => Pill(
              connected ? 'Connected' : 'Not connected — using saved data',
              color: connected ? TrustTraceTheme.successGreen : TrustTraceTheme.warningAmber,
              icon: connected ? Icons.cloud_done_outlined : Icons.cloud_off_outlined,
            ),
          ),
          const SizedBox(height: 14),
          TextField(
            controller: ctrl,
            autocorrect: false,
            keyboardType: TextInputType.url,
            decoration: const InputDecoration(
              labelText: 'API URL',
              hintText: 'https://trusttrace.example.com/api',
              helperText: 'On a local network, use your computer\'s IP, e.g. http://<computer-ip>:3001/api',
              helperMaxLines: 2,
              border: OutlineInputBorder(),
              isDense: true,
            ),
          ),
        ],
      ),
      actions: [
        TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('Cancel')),
        FilledButton(
          onPressed: () async {
            await ApiService.setServerUrl(ctrl.text);
            await ApiService.fetchAllData();
            onSaved?.call();
            if (ctx.mounted) Navigator.pop(ctx);
          },
          child: const Text('Save'),
        ),
      ],
    ),
  );
}

class AuthScreen extends StatefulWidget {
  final void Function(Map<String, dynamic> user, String? message) onAuthenticated;
  /// Tests only: skip the network call for /auth/providers.
  final Map<String, dynamic>? providersForTest;
  const AuthScreen({super.key, required this.onAuthenticated, this.providersForTest});

  @override
  State<AuthScreen> createState() => _AuthScreenState();
}

const _steps = {
  'student': ['Account type', 'Your details', 'Your studies'],
  'recruiter': ['Account type', 'Your details', 'Company', 'Verification'],
  'admin': ['Account type', 'Your details', 'Institution', 'Verification'],
};

class _Proof {
  final String dataUrl;
  final String fileName;
  final Uint8List? preview;
  const _Proof(this.dataUrl, this.fileName, this.preview);
}

class _AuthScreenState extends State<AuthScreen> {
  bool _isRegister = false;
  int _step = 0;
  String _role = 'student';
  String? _field;
  bool _obscure = true;
  String _loading = '';
  String? _error;
  Map<String, dynamic> _providers = const {};
  _Proof? _proof;
  bool _devOpen = ApiService.developerTokenNotifier.value != null;
  int _taps = 0;
  DateTime _lastTap = DateTime(2000);
  // A Google identity waiting for the rest of sign-up.
  ({String provider, String idToken})? _pendingSocial;
  String? _notice;
  // Set when the email already has credentials waiting: they must confirm it from their inbox first.
  String? _verifySent;

  final _name = TextEditingController();
  final _email = TextEditingController();
  final _password = TextEditingController();
  final _university = TextEditingController();
  final _studentId = TextEditingController();
  final _company = TextEditingController();
  final _jobTitle = TextEditingController();
  final _companyRegId = TextEditingController();
  final _department = TextEditingController();

  // Institution from the registry: IPTA/IPTS, then an approved institution, or
  // "My institution is not listed" (a request for the Platform Operator).
  static const _notListed = '__not_listed__';
  String? _institutionCategory;
  String? _institutionId;
  List<Map<String, dynamic>> _institutions = [];
  bool _institutionsLoading = false;

  Future<void> _loadInstitutions(String category) async {
    setState(() {
      _institutionCategory = category;
      _institutionId = null;
      _institutionsLoading = true;
    });
    final list = await ApiService.institutions(category);
    if (!mounted || _institutionCategory != category) return;
    setState(() {
      _institutions = list;
      _institutionsLoading = false;
    });
  }

  String? _institutionProblem() {
    if (_institutionCategory == null) return 'Choose IPTA or IPTS.';
    if (_institutionId == null) return 'Choose your institution.';
    if (_institutionId == _notListed && _university.text.trim().length < 3) return 'Enter the full name of your institution.';
    return null;
  }

  Map<String, dynamic> get _institutionFields {
    if (_role != 'student' && _role != 'admin') return {'university': ''};
    if (_institutionId == _notListed) {
      return {
        'institutionRequest': {'name': _university.text.trim(), 'category': _institutionCategory},
        'university': _university.text.trim(),
      };
    }
    final chosen = _institutions.where((i) => i['id'] == _institutionId).firstOrNull;
    return {'institutionId': _institutionId, 'university': '${chosen?['name'] ?? ''}'};
  }

  List<Widget> _institutionPicker(String label) => [
        DropdownButtonFormField<String>(
          isExpanded: true,
          initialValue: _institutionCategory,
          decoration: _dec('Institution category'),
          items: const [
            DropdownMenuItem(value: 'IPTA', child: Text('IPTA — public university')),
            DropdownMenuItem(value: 'IPTS', child: Text('IPTS — private university or college')),
          ],
          onChanged: (v) => v == null ? null : _loadInstitutions(v),
        ),
        const SizedBox(height: 12),
        DropdownButtonFormField<String>(
          key: ValueKey('inst-$_institutionCategory-${_institutions.length}'),
          isExpanded: true,
          initialValue: _institutionId,
          decoration: _dec(label, hint: _institutionsLoading ? 'Loading…' : null),
          items: [
            ..._institutions.map((i) => DropdownMenuItem(value: '${i['id']}', child: Text('${i['name']}', overflow: TextOverflow.ellipsis))),
            if (_institutionCategory != null) const DropdownMenuItem(value: _notListed, child: Text('My institution is not listed')),
          ],
          onChanged: _institutionCategory == null ? null : (v) => setState(() => _institutionId = v),
        ),
        if (_institutionId == _notListed) ...[
          const SizedBox(height: 12),
          TextField(
            controller: _university,
            textCapitalization: TextCapitalization.words,
            decoration: _dec('Institution name', helper: 'We\'ll send a request to the TrustTrace Platform Operator. Your account works while it is reviewed.'),
          ),
        ],
      ];

  List<String> get _stepNames => _steps[_role]!;
  bool get _lastStep => _step == _stepNames.length - 1;
  EmailInfo get _emailInfo => classifyEmail(_email.text, _role);
  bool get _needsProof => _role != 'student' && !_emailInfo.institutional;

  Timer? _providersRetry;
  bool _loadingProviders = false;

  @override
  void initState() {
    super.initState();
    _loadProviders();
    ApiService.serverConnectedNotifier.addListener(_onServerConnection);
    _email.addListener(() => setState(() {}));
  }

  /// The Google button depends on the server's settings. On a first
  /// launch the request can fail while iOS is still asking for Local Network
  /// access (or the server is starting), so keep retrying until it answers.
  Future<void> _loadProviders() async {
    if (_loadingProviders) return;
    _loadingProviders = true;
    _providersRetry?.cancel();
    final p = widget.providersForTest ?? await ApiService.providers();
    _loadingProviders = false;
    if (!mounted) return;
    setState(() => _providers = p);
    if (p['unreachable'] == true) _providersRetry = Timer(const Duration(seconds: 5), _loadProviders);
  }

  void _onServerConnection() {
    if (ApiService.serverConnectedNotifier.value && _providers['unreachable'] == true) _loadProviders();
  }

  @override
  void dispose() {
    _providersRetry?.cancel();
    ApiService.serverConnectedNotifier.removeListener(_onServerConnection);
    for (final c in [_name, _email, _password, _university, _studentId, _company, _jobTitle, _companyRegId, _department]) {
      c.dispose();
    }
    super.dispose();
  }

  Map<String, dynamic> get _profileFields => {
        'role': _role,
        'name': _name.text.trim(),
        ..._institutionFields,
        'studentId': _studentId.text.trim(),
        'fieldOfStudy': _field ?? '',
        'companyName': _company.text.trim(),
        'jobTitle': _jobTitle.text.trim(),
        'companyRegId': _companyRegId.text.trim(),
        'departmentRole': _department.text.trim(),
        if (_proof != null) 'verificationProof': {'dataUrl': _proof!.dataUrl, 'fileName': _proof!.fileName},
      };

  Future<void> _run(String key, Future<ApiResult> Function() call) async {
    setState(() {
      _loading = key;
      _error = null;
    });
    final res = await call();
    if (!mounted) return;
    setState(() => _loading = '');
    if (res.ok && res.data['verificationRequired'] == true) {
      setState(() => _verifySent = res.data['message']?.toString());
    } else if (res.ok && ApiService.currentUser != null) {
      widget.onAuthenticated(ApiService.currentUser!, res.data['message']?.toString());
    } else {
      if (res.data['needsOnboarding'] == true) setState(() => _isRegister = true);
      setState(() => _error = res.error);
    }
  }

  String? _stepError() {
    switch (_stepNames[_step]) {
      case 'Your details':
        if (_name.text.trim().isEmpty) return 'Enter your full name.';
        if (_emailInfo.kind == EmailKind.invalid) return 'Enter a valid email address.';
        if (_emailInfo.kind == EmailKind.disposable) return 'Disposable email addresses are not accepted.';
        if (_pendingSocial == null && _password.text.length < 8) return 'Use at least 8 characters for your password.';
      case 'Your studies':
        if (_field == null) return 'Choose your programme.';
        final problem = _institutionProblem();
        if (problem != null) return problem;
      case 'Company':
        if (_company.text.trim().isEmpty) return 'Enter your company name.';
      case 'Institution':
        final problem = _institutionProblem();
        if (problem != null) return problem;
      case 'Verification':
        if (_needsProof && _proof == null) return 'Attach your ${_role == 'admin' ? 'staff' : 'corporate'} ID to continue.';
    }
    return null;
  }

  void _submit() {
    FocusScope.of(context).unfocus();
    if (!_isRegister) {
      if (_email.text.trim().isEmpty || _password.text.isEmpty) return setState(() => _error = 'Enter your email and password.');
      _run('form', () => ApiService.login(_email.text, _password.text));
      return;
    }
    final problem = _stepError();
    if (problem != null) return setState(() => _error = problem);
    if (!_lastStep) {
      return setState(() {
        _error = null;
        _step++;
      });
    }
    final pending = _pendingSocial;
    if (pending != null) {
      _completeSocialSignup(pending.provider, pending.idToken);
      return;
    }
    _run('form', () => ApiService.register({..._profileFields, 'email': _email.text.trim(), 'password': _password.text}));
  }

  void _toggleMode() => setState(() {
        _isRegister = !_isRegister;
        _step = 0;
        _error = null;
        _notice = null;
        _pendingSocial = null;
      });

  // Hidden developer gesture: 7 quick taps (or long-presses) on the version label.
  void _versionTap() {
    final now = DateTime.now();
    _taps = now.difference(_lastTap) < const Duration(milliseconds: 1500) ? _taps + 1 : 1;
    _lastTap = now;
    if (_taps >= 7) {
      _taps = 0;
      HapticFeedback.heavyImpact();
      setState(() => _devOpen = true);
    }
  }

  String _label(String provider) => 'Google';

  // First contact with a Google identity: sign in, or start sign-up.
  Future<void> _handleProviderToken(String provider, String idToken, String name) async {
    if (_isRegister && _pendingSocial != null && _lastStep) return _completeSocialSignup(provider, idToken);
    setState(() {
      _loading = provider;
      _error = null;
      _notice = null;
    });
    final res = await ApiService.oauthSignIn(provider, idToken, {if (name.isNotEmpty) 'name': name});
    if (!mounted) return;
    setState(() => _loading = '');
    if (res.ok && res.data['needsOnboarding'] == true) {
      final profile = Map<String, dynamic>.from(res.data['profile'] ?? {});
      setState(() {
        _pendingSocial = (provider: provider, idToken: idToken);
        _email.text = '${profile['email'] ?? ''}';
        if (_name.text.trim().isEmpty) _name.text = '${profile['name'] ?? name}';
        _password.clear();
        _isRegister = true;
        _step = 0;
        _notice = 'Signing up with ${_label(provider)} as ${_email.text}. Choose your account type, then complete your details.';
      });
      return;
    }
    if (res.ok && ApiService.currentUser != null) {
      widget.onAuthenticated(ApiService.currentUser!, res.data['message']?.toString());
      return;
    }
    setState(() {
      if (res.data['code'] == 'LINK_REQUIRED') {
        _isRegister = false;
        _email.text = '${res.data['email'] ?? _email.text}';
        _password.clear();
      }
      _error = res.error;
    });
  }

  Future<void> _completeSocialSignup(String provider, String idToken) async {
    final res = await _runResult(provider, () => ApiService.oauthSignIn(provider, idToken, {..._profileFields, 'signup': true}));
    if (res != null && !res.ok && mounted && '${res.data['error'] ?? ''}'.toLowerCase().contains('expired')) {
      setState(() => _error =
          'Your ${_label(provider)} sign-in timed out while you filled in the form. Go back to the first step and choose ${_label(provider)} again — your answers are kept.');
    }
  }

  Future<ApiResult?> _runResult(String key, Future<ApiResult> Function() call) async {
    setState(() {
      _loading = key;
      _error = null;
    });
    final res = await call();
    if (!mounted) return null;
    setState(() => _loading = '');
    if (res.ok && ApiService.currentUser != null) {
      widget.onAuthenticated(ApiService.currentUser!, res.data['message']?.toString());
    } else {
      setState(() => _error = res.error);
    }
    return res;
  }

  Future<void> _social(Future<SocialToken> Function() get) async {
    final r = await get();
    if (!mounted) return;
    if (r.error != null) return setState(() => _error = r.error);
    if (r.token != null) await _handleProviderToken(r.provider, r.token!, r.name);
  }

  Future<void> _google() => _social(() => SocialAuth.google(_providers));

  Future<void> _attachProof(String source) async {
    if (source == 'camera') {
      final doc = await captureDocument(context, title: 'Scan your ID');
      if (doc != null) setState(() => _proof = _Proof('data:image/jpeg;base64,${base64Encode(doc.jpeg)}', 'id_scan.jpg', doc.jpeg));
      return;
    }
    final picked = source == 'gallery' ? await ApiService.pickFromGallery() : await ApiService.pickFromFiles();
    if (picked == null) return;
    final dataUrl = '${picked['base64Data'] ?? ''}';
    if (dataUrl.length > 5.5 * 1024 * 1024) return setState(() => _error = 'That file is larger than 4 MB.');
    Uint8List? preview;
    try {
      final b64 = '${picked['previewBase64'] ?? ''}';
      if (b64.isNotEmpty) preview = base64Decode(b64);
    } catch (_) {}
    setState(() {
      _proof = _Proof(dataUrl, '${picked['fileName'] ?? 'id_document'}', preview);
      _error = null;
    });
  }

  InputDecoration _dec(String label, {String? hint, String? helper, Widget? suffix}) => InputDecoration(
        labelText: label,
        hintText: hint,
        helperText: helper,
        helperMaxLines: 2,
        border: const OutlineInputBorder(),
        isDense: true,
        suffixIcon: suffix,
      );

  // ---------------------------------------------------------------------------
  @override
  Widget build(BuildContext context) {
    final hint = Theme.of(context).hintColor;
    return Scaffold(
      appBar: AppBar(
        titleSpacing: 14,
        title: const Row(children: [
          BrandLogoBadge(size: 30, borderRadius: 8),
          SizedBox(width: 10),
          Flexible(child: Text('TrustTrace', overflow: TextOverflow.ellipsis, style: TextStyle(fontWeight: FontWeight.w800, fontSize: 18))),
        ]),
        actions: [
          IconButton(
            tooltip: 'Server connection',
            onPressed: () => showServerConnectionDialog(context, onSaved: _loadProviders),
            icon: const Icon(Icons.dns_outlined, size: 20),
          ),
          const ThemeSwitcherBar(),
          const SizedBox(width: 6),
        ],
      ),
      body: SafeArea(
        child: Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 460),
            child: ListView(
              padding: const EdgeInsets.fromLTRB(16, 22, 16, 24),
              children: [
                Text(_isRegister ? 'Create your account' : 'Welcome back',
                    textAlign: TextAlign.center, style: const TextStyle(fontSize: 25, fontWeight: FontWeight.w800, letterSpacing: -0.4)),
                const SizedBox(height: 6),
                Text(
                  _isRegister ? 'Verified credentials, mapped to the skills that matter.' : 'Sign in to your wallet or verifier.',
                  textAlign: TextAlign.center,
                  style: TextStyle(color: hint, fontSize: 14),
                ),
                const SizedBox(height: 20),
                Card(
                  child: Padding(
                    padding: const EdgeInsets.fromLTRB(18, 20, 18, 14),
                    child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                      if (_isRegister) ...[_stepper(context), const SizedBox(height: 18)],
                      AnimatedSize(
                        duration: const Duration(milliseconds: 200),
                        child: _error == null ? const SizedBox(width: double.infinity) : _errorBox(),
                      ),
                      if (_notice != null && _isRegister && _pendingSocial != null) _noticeBox(),
                      if (_verifySent != null) _messageBox(_verifySent!),
                      if (!_isRegister) ...[_socialButtons(context, dividerLabel: 'or sign in with email', dividerBelow: true), const SizedBox(height: 4)],
                      AnimatedSwitcher(
                        duration: const Duration(milliseconds: 220),
                        child: KeyedSubtree(
                          key: ValueKey(_isRegister ? '$_role-$_step' : 'login'),
                          child: _isRegister ? _registerStep(context) : _loginFields(),
                        ),
                      ),
                      const SizedBox(height: 18),
                      _actions(),
                      if (_isRegister && _step == 0 && (_pendingSocial == null || (_error ?? '').contains('timed out')))
                        _socialButtons(context, dividerLabel: 'or sign up faster with', signup: true),
                      const SizedBox(height: 8),
                      Wrap(
                        alignment: WrapAlignment.center,
                        crossAxisAlignment: WrapCrossAlignment.center,
                        children: [
                          Text(_isRegister ? 'Already on TrustTrace?' : 'New to TrustTrace?', style: TextStyle(color: hint, fontSize: 13)),
                          TextButton(onPressed: _toggleMode, child: Text(_isRegister ? 'Sign in' : 'Create an account', style: const TextStyle(fontWeight: FontWeight.w800))),
                        ],
                      ),
                    ]),
                  ),
                ),
                if (_devOpen) ...[
                  const SizedBox(height: 12),
                  _DeveloperCard(
                    keyRequired: _providers['demoLogin'] != true,
                    busyId: _loading,
                    onClose: () => setState(() => _devOpen = false),
                    onPick: (a) {
                      _email.text = '${a['email']}';
                      _password.clear();
                      _run('${a['id']}', () => ApiService.demoLoginAs('${a['id']}'));
                    },
                  ),
                ],
                const SizedBox(height: 14),
                Center(
                  child: GestureDetector(
                    behavior: HitTestBehavior.opaque,
                    onTap: _versionTap,
                    onLongPress: _versionTap,
                    child: Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 8),
                      child: Text('TrustTrace v$kAppVersion', style: TextStyle(fontSize: 11.5, color: hint.withValues(alpha: 0.7))),
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _errorBox() => Container(
        key: ValueKey(_error),
        margin: const EdgeInsets.only(bottom: 14),
        padding: const EdgeInsets.all(11),
        decoration: BoxDecoration(color: TrustTraceTheme.dangerRed.withValues(alpha: 0.08), borderRadius: BorderRadius.circular(12)),
        child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
          const Icon(Icons.error_outline, color: TrustTraceTheme.dangerRed, size: 18),
          const SizedBox(width: 8),
          Expanded(child: Text(_error!, style: const TextStyle(fontSize: 12.5, color: TrustTraceTheme.dangerRed, fontWeight: FontWeight.w600))),
        ]),
      );

  Widget _stepper(BuildContext context) {
    final names = _stepNames;
    return Row(children: [
      for (var i = 0; i < names.length; i++) ...[
        if (i > 0) const SizedBox(width: 6),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            AnimatedContainer(
              duration: const Duration(milliseconds: 250),
              height: 4,
              decoration: BoxDecoration(color: i <= _step ? TrustTraceTheme.linkedInBlue : Theme.of(context).dividerColor, borderRadius: BorderRadius.circular(4)),
            ),
            const SizedBox(height: 5),
            Text(names[i],
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(fontSize: 10.5, fontWeight: FontWeight.w700, color: i == _step ? TrustTraceTheme.linkedInBlue : Theme.of(context).hintColor)),
          ]),
        ),
      ],
    ]);
  }

  Widget _passwordField() => TextField(
        controller: _password,
        obscureText: _obscure,
        autofillHints: [_isRegister ? AutofillHints.newPassword : AutofillHints.password],
        onSubmitted: (_) => _submit(),
        decoration: _dec('Password',
            helper: _isRegister ? 'At least 8 characters.' : null,
            suffix: IconButton(
              icon: Icon(_obscure ? Icons.visibility_outlined : Icons.visibility_off_outlined, size: 19),
              onPressed: () => setState(() => _obscure = !_obscure),
            )),
      );

  Widget _loginFields() => Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        TextField(
          controller: _email,
          keyboardType: TextInputType.emailAddress,
          autocorrect: false,
          autofillHints: const [AutofillHints.email],
          decoration: _dec('Email'),
        ),
        const SizedBox(height: 12),
        _passwordField(),
      ]);

  Widget _registerStep(BuildContext context) {
    final hint = Theme.of(context).hintColor;
    switch (_stepNames[_step]) {
      case 'Account type':
        return Column(children: [
          for (final (id, icon, label, blurb) in [
            ('student', Icons.school_outlined, 'Student', 'Collect verified certificates and share your skill profile.'),
            ('recruiter', Icons.work_outline, 'Recruiter', 'Verify candidates instantly. Requires company verification.'),
            ('admin', Icons.account_balance_outlined, 'University staff', 'Issue and approve credentials. Requires staff verification.'),
          ])
            Padding(
              padding: const EdgeInsets.only(bottom: 8),
              child: _RoleCard(
                icon: icon,
                label: label,
                blurb: blurb,
                selected: _role == id,
                onTap: () => setState(() {
                  _role = id;
                  _error = null;
                }),
              ),
            ),
        ]);
      case 'Your details':
        final info = _emailInfo;
        final emailHelper = _role != 'student' && _email.text.contains('@') && info.kind != EmailKind.invalid
            ? info.institutional
                ? '✓ ${info.domain} looks like a ${_role == 'admin' ? 'university' : 'company'} domain.'
                : '${info.domain} is a ${info.kind == EmailKind.disposable ? 'disposable' : 'personal'} address — you’ll upload an ID next.'
            : null;
        return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          TextField(controller: _name, textCapitalization: TextCapitalization.words, autofillHints: const [AutofillHints.name], decoration: _dec('Full name', hint: 'As shown on your certificates')),
          const SizedBox(height: 12),
          TextField(
            controller: _email,
            readOnly: _pendingSocial != null,
            keyboardType: TextInputType.emailAddress,
            autocorrect: false,
            autofillHints: const [AutofillHints.email],
            decoration: _dec(_role == 'recruiter' ? 'Work email' : _role == 'admin' ? 'University email' : 'Email', helper: emailHelper),
          ),
          const SizedBox(height: 12),
          if (_pendingSocial == null)
            _passwordField()
          else
            Row(children: [
              const Icon(Icons.verified_rounded, size: 16, color: TrustTraceTheme.successGreen),
              const SizedBox(width: 6),
              Expanded(
                child: Text('Verified by ${_label(_pendingSocial!.provider)} — no password needed.',
                    style: TextStyle(fontSize: 12, color: Theme.of(context).hintColor)),
              ),
            ]),
        ]);
      case 'Your studies':
        return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          FieldDropdown(value: _field, onChanged: (v) => setState(() => _field = v)),
          const SizedBox(height: 12),
          ..._institutionPicker('University'),
          const SizedBox(height: 12),
          TextField(controller: _studentId, decoration: _dec('Student ID (optional)', helper: 'Included on credentials issued to you.')),
        ]);
      case 'Company':
        return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          TextField(controller: _company, textCapitalization: TextCapitalization.words, decoration: _dec('Company')),
          const SizedBox(height: 12),
          TextField(controller: _jobTitle, textCapitalization: TextCapitalization.words, decoration: _dec('Job title', hint: 'Talent Acquisition')),
          const SizedBox(height: 12),
          TextField(controller: _companyRegId, decoration: _dec('Company registration no. (optional)', helper: 'Helps the registrar verify you faster.')),
        ]);
      case 'Institution':
        return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          ..._institutionPicker('Institution'),
          const SizedBox(height: 12),
          TextField(controller: _department, textCapitalization: TextCapitalization.words, decoration: _dec('Department or role', hint: 'Office of the Registrar')),
        ]);
      default:
        final info = _emailInfo;
        final ok = info.institutional;
        final color = ok ? TrustTraceTheme.successGreen : TrustTraceTheme.warningAmber;
        return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Container(
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(color: color.withValues(alpha: 0.1), borderRadius: BorderRadius.circular(12)),
            child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Icon(ok ? Icons.verified_outlined : Icons.info_outline, size: 18, color: color),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  ok
                      ? 'Your ${_role == 'admin' ? 'university' : 'company'} email (${info.domain}) counts as proof. An ID is optional but speeds up approval.'
                      : '${info.domain} is a personal address, so we need your ${_role == 'admin' ? 'staff' : 'corporate'} ID.',
                  style: const TextStyle(fontSize: 12.5, height: 1.35),
                ),
              ),
            ]),
          ),
          const SizedBox(height: 12),
          if (_proof != null)
            Container(
              padding: const EdgeInsets.all(10),
              decoration: BoxDecoration(border: Border.all(color: Theme.of(context).dividerColor), borderRadius: BorderRadius.circular(12)),
              child: Row(children: [
                ClipRRect(
                  borderRadius: BorderRadius.circular(6),
                  child: _proof!.preview != null
                      ? Image.memory(_proof!.preview!, width: 56, height: 40, fit: BoxFit.cover)
                      : Container(width: 56, height: 40, color: TrustTraceTheme.linkedInBlue.withValues(alpha: 0.1), child: const Icon(Icons.description_outlined, color: TrustTraceTheme.linkedInBlue)),
                ),
                const SizedBox(width: 10),
                Expanded(child: Text(_proof!.fileName, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 13))),
                IconButton(onPressed: () => setState(() => _proof = null), icon: const Icon(Icons.close_rounded, size: 19), tooltip: 'Remove'),
              ]),
            )
          else
            Row(children: [
              for (final (src, icon, label) in [('camera', Icons.document_scanner_outlined, 'Scan ID'), ('gallery', Icons.photo_library_outlined, 'Photos'), ('files', Icons.picture_as_pdf_outlined, 'Files')]) ...[
                if (src != 'camera') const SizedBox(width: 8),
                Expanded(
                  child: OutlinedButton(
                    onPressed: () => _attachProof(src),
                    style: OutlinedButton.styleFrom(padding: const EdgeInsets.symmetric(vertical: 14), shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14))),
                    child: Column(children: [Icon(icon, size: 21), const SizedBox(height: 4), Text(label, style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w700))]),
                  ),
                ),
              ],
            ]),
          const SizedBox(height: 12),
          Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
            const Icon(Icons.shield_outlined, size: 15, color: TrustTraceTheme.linkedInBlue),
            const SizedBox(width: 6),
            Expanded(
              child: Text('Your account stays pending until a registrar approves it. The document is only seen by reviewers and deleted after approval.',
                  style: TextStyle(fontSize: 11.5, color: hint, height: 1.35)),
            ),
          ]),
        ]);
    }
  }

  Widget _actions() {
    final busy = _loading.isNotEmpty;
    final label = !_isRegister
        ? 'Sign in'
        : _lastStep
            ? (_role == 'student' ? 'Create account' : 'Submit for verification')
            : 'Continue';
    return Row(children: [
      if (_isRegister && _step > 0) ...[
        SizedBox(
          width: 50,
          height: 50,
          child: OutlinedButton(
            onPressed: busy ? null : () => setState(() {
              _error = null;
              _step--;
            }),
            style: OutlinedButton.styleFrom(padding: EdgeInsets.zero, shape: const CircleBorder()),
            child: const Icon(Icons.arrow_back_rounded, size: 20),
          ),
        ),
        const SizedBox(width: 10),
      ],
      Expanded(
        child: FilledButton(
          onPressed: busy ? null : _submit,
          style: FilledButton.styleFrom(minimumSize: const Size.fromHeight(50), shape: const StadiumBorder()),
          child: _loading == 'form'
              ? const SizedBox(width: 20, height: 20, child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white))
              : Text(label, style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 15)),
        ),
      ),
    ]);
  }

  Widget _messageBox(String text) => Container(
        margin: const EdgeInsets.only(bottom: 14),
        padding: const EdgeInsets.all(12),
        decoration: BoxDecoration(
          color: TrustTraceTheme.linkedInBlue.withValues(alpha: 0.08),
          borderRadius: BorderRadius.circular(12),
          border: Border.all(color: TrustTraceTheme.linkedInBlue.withValues(alpha: 0.25)),
        ),
        child: Text(text, style: const TextStyle(fontSize: 12.5, height: 1.35)),
      );

  Widget _noticeBox() => Container(
        margin: const EdgeInsets.only(bottom: 14),
        padding: const EdgeInsets.all(12),
        decoration: BoxDecoration(
          color: TrustTraceTheme.linkedInBlue.withValues(alpha: 0.08),
          borderRadius: BorderRadius.circular(12),
          border: Border.all(color: TrustTraceTheme.linkedInBlue.withValues(alpha: 0.25)),
        ),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(_notice!, style: const TextStyle(fontSize: 12.5, height: 1.35)),
          TextButton(
            style: TextButton.styleFrom(padding: EdgeInsets.zero, minimumSize: const Size(0, 32)),
            onPressed: () => setState(() {
              _pendingSocial = null;
              _notice = null;
              _email.clear();
            }),
            child: const Text('Use email instead', style: TextStyle(fontWeight: FontWeight.w800)),
          ),
        ]),
      );

  // Google. Hidden in production until configured; on a development server it
  // shows disabled with the setting to add.
  Widget _socialButtons(BuildContext context, {required String dividerLabel, bool dividerBelow = false, bool signup = false}) {
    final busy = _loading.isNotEmpty;
    final hints = _providers['setupHints'] == true;
    final googleOn = _providers['google']?['enabled'] == true;
    final showGoogle = googleOn || hints;
    if (!showGoogle) return const SizedBox.shrink();
    final verb = signup ? 'Sign up with' : 'Continue with';
    final hint = Theme.of(context).hintColor;
    final missing = [if (showGoogle && !googleOn) 'GOOGLE_CLIENT_ID + GOOGLE_IOS_CLIENT_ID'];

    final divider = Padding(
      padding: const EdgeInsets.symmetric(vertical: 12),
      child: Row(children: [
        const Expanded(child: Divider()),
        Padding(padding: const EdgeInsets.symmetric(horizontal: 10), child: Text(dividerLabel, style: TextStyle(color: hint, fontSize: 12))),
        const Expanded(child: Divider()),
      ]),
    );

    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      if (!dividerBelow) divider,
      if (showGoogle)
        OutlinedButton.icon(
          onPressed: busy || !googleOn ? null : _google,
          style: OutlinedButton.styleFrom(minimumSize: const Size.fromHeight(46), shape: const StadiumBorder()),
          icon: _loading == 'google'
              ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
              : Text('G', style: TextStyle(fontWeight: FontWeight.w900, fontSize: 17, color: googleOn ? const Color(0xFF4285F4) : hint)),
          label: Text('$verb Google', style: const TextStyle(fontWeight: FontWeight.w700)),
        ),
      if (missing.isNotEmpty)
        Padding(
          padding: const EdgeInsets.only(top: 8),
          child: Text(
            'Developer note: not set up on this server yet — add ${missing.join(' and ')} to .env and restart (docs/SOCIAL_SIGN_IN.md). Hidden in production until configured.',
            style: TextStyle(fontSize: 11, color: hint, height: 1.3),
          ),
        ),
      if (dividerBelow) divider,
    ]);
  }
}

class _RoleCard extends StatelessWidget {
  final IconData icon;
  final String label;
  final String blurb;
  final bool selected;
  final VoidCallback onTap;
  const _RoleCard({required this.icon, required this.label, required this.blurb, required this.selected, required this.onTap});

  @override
  Widget build(BuildContext context) {
    const blue = TrustTraceTheme.linkedInBlue;
    return Semantics(
      selected: selected,
      button: true,
      child: Material(
        color: selected ? blue.withValues(alpha: 0.07) : Colors.transparent,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(14),
          side: BorderSide(color: selected ? blue : Theme.of(context).dividerColor, width: selected ? 1.5 : 1),
        ),
        child: InkWell(
          borderRadius: BorderRadius.circular(14),
          onTap: onTap,
          child: Padding(
            padding: const EdgeInsets.all(12),
            child: Row(children: [
              AnimatedContainer(
                duration: const Duration(milliseconds: 180),
                width: 42,
                height: 42,
                decoration: BoxDecoration(color: selected ? blue : Theme.of(context).dividerColor.withValues(alpha: 0.35), borderRadius: BorderRadius.circular(12)),
                child: Icon(icon, color: selected ? Colors.white : Theme.of(context).hintColor, size: 21),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text(label, style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 14.5)),
                  const SizedBox(height: 2),
                  Text(blurb, style: TextStyle(fontSize: 12, color: Theme.of(context).hintColor, height: 1.3)),
                ]),
              ),
              if (selected) const Icon(Icons.check_circle_rounded, color: blue, size: 20),
            ]),
          ),
        ),
      ),
    );
  }
}

/// Presenter tools, revealed by the hidden gesture. Needs the server's
/// developer key unless the server already allows demo logins.
class _DeveloperCard extends StatefulWidget {
  final bool keyRequired;
  final String busyId;
  final VoidCallback onClose;
  final void Function(Map<String, dynamic> account) onPick;
  const _DeveloperCard({required this.keyRequired, required this.busyId, required this.onClose, required this.onPick});

  @override
  State<_DeveloperCard> createState() => _DeveloperCardState();
}

class _DeveloperCardState extends State<_DeveloperCard> {
  final _key = TextEditingController();
  List<Map<String, dynamic>> _accounts = [];
  bool _loading = false;
  String? _error;

  bool get _unlocked => ApiService.developerTokenNotifier.value != null;

  @override
  void initState() {
    super.initState();
    if (_unlocked) {
      _loadAccounts();
    } else if (!widget.keyRequired) {
      _unlock();
    }
  }

  @override
  void dispose() {
    _key.dispose();
    super.dispose();
  }

  Future<void> _loadAccounts() async {
    final list = await ApiService.demoAccounts();
    if (mounted) setState(() => _accounts = list);
  }

  Future<void> _unlock() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    final res = await ApiService.developerUnlock(_key.text);
    if (!mounted) return;
    setState(() {
      _loading = false;
      if (res.ok) {
        _accounts = ApiService.credentialsOf(res.data['demoAccounts']);
        _key.clear();
      } else {
        _error = res.error;
      }
    });
  }

  @override
  Widget build(BuildContext context) {
    final hint = Theme.of(context).hintColor;
    return Card(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(14, 8, 6, 14),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Row(children: [
            const Icon(Icons.code_rounded, size: 16, color: TrustTraceTheme.linkedInBlue),
            const SizedBox(width: 6),
            Text('DEVELOPER MODE', style: TextStyle(fontSize: 11, fontWeight: FontWeight.w800, letterSpacing: 0.6, color: hint)),
            const Spacer(),
            if (_unlocked)
              TextButton(
                onPressed: () async {
                  await ApiService.setDeveloperToken(null);
                  widget.onClose();
                },
                child: const Text('Exit', style: TextStyle(fontSize: 12.5)),
              ),
            IconButton(onPressed: widget.onClose, icon: const Icon(Icons.close_rounded, size: 19), tooltip: 'Hide'),
          ]),
          Padding(
            padding: const EdgeInsets.only(right: 8),
            child: !_unlocked
                ? Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                    Text('Enter the developer key to use the presentation accounts.', style: TextStyle(fontSize: 12.5, color: hint)),
                    const SizedBox(height: 10),
                    Row(children: [
                      Expanded(
                        child: TextField(
                          controller: _key,
                          obscureText: true,
                          autocorrect: false,
                          onSubmitted: (_) => _unlock(),
                          decoration: InputDecoration(hintText: 'Developer key', errorText: _error, border: const OutlineInputBorder(), isDense: true, prefixIcon: const Icon(Icons.key_rounded, size: 18)),
                        ),
                      ),
                      const SizedBox(width: 8),
                      FilledButton(
                        onPressed: _loading ? null : _unlock,
                        style: FilledButton.styleFrom(shape: const StadiumBorder(), minimumSize: const Size(0, 44)),
                        child: _loading ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white)) : const Text('Unlock'),
                      ),
                    ]),
                  ])
                : Column(children: [
                    if (_accounts.isEmpty) Text('Loading demo accounts…', style: TextStyle(fontSize: 12.5, color: hint)),
                    for (final a in _accounts)
                      Padding(
                        padding: const EdgeInsets.only(top: 8),
                        child: OutlinedButton(
                          onPressed: widget.busyId.isNotEmpty ? null : () => widget.onPick(a),
                          style: OutlinedButton.styleFrom(padding: const EdgeInsets.all(10), shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12))),
                          child: Row(children: [
                            CircleAvatar(
                              radius: 16,
                              backgroundColor: TrustTraceTheme.linkedInBlue.withValues(alpha: 0.12),
                              child: Icon(a['role'] == 'admin' ? Icons.account_balance_outlined : Icons.work_outline, size: 16, color: TrustTraceTheme.linkedInBlue),
                            ),
                            const SizedBox(width: 10),
                            Expanded(
                              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                                Text('${a['name']}', maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 13)),
                                Text('${a['email']}', maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 11.5, color: hint)),
                              ]),
                            ),
                            if (widget.busyId == a['id'])
                              const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
                            else
                              const Icon(Icons.chevron_right),
                          ]),
                        ),
                      ),
                  ]),
          ),
        ]),
      ),
    );
  }
}
