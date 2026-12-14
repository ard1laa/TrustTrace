import 'dart:async';
import 'dart:convert';
import 'package:flutter/foundation.dart' show visibleForTesting;
import 'package:flutter/material.dart' show ThemeMode, ValueNotifier;
import 'package:flutter/services.dart';
import 'package:http/http.dart' as http;
import '../core/p256.dart';
import '../theme/trusttrace_theme.dart';
import 'local_store.dart';

/// Result of an API call. `offline` is true when the server couldn't be reached.
class ApiResult {
  final int status;
  final Map<String, dynamic> data;
  final bool offline;
  final bool timedOut;
  const ApiResult(this.status, this.data, {this.offline = false, this.timedOut = false});

  bool get ok => status >= 200 && status < 300;
  String? get error => ok
      ? null
      : (data['error']?.toString() ??
          (timedOut ? ApiService.timeoutMessage : offline ? ApiService.offlineMessage : 'Something went wrong. Please try again.'));
}

/// Obsolete student "wallet" secrets (removed in Stage 5): never kept on the device.
const walletSecretFields = ['privateKeyHex', 'seedPhrase', 'mnemonic', 'recoveryPhrase', 'walletPrivateKey', 'privateKey', 'seedBackup'];
Map<String, dynamic> withoutWalletSecrets(Map<String, dynamic> user) => {
      for (final e in user.entries)
        if (!walletSecretFields.contains(e.key)) e.key: e.value,
    };

/// An original certificate file opened through the authorised API (Stage 4).
class OriginalFileResult {
  final Uint8List? bytes;
  final Map<String, dynamic> original;
  final String viewerRole;
  final String? error;
  const OriginalFileResult({this.bytes, this.original = const {}, this.viewerRole = '', this.error});
  bool get ok => bytes != null && error == null;
}

/// Single client for the TrustTrace API shared with the web app.
/// Reads fall back to the Hive cache; writes require a connection.
class ApiService {
  static const offlineMessage = "Can't reach the TrustTrace server. Check your connection (and the server address in Profile) and try again.";
  static const timeoutMessage = 'The server took too long to respond. If it was idle it may be starting up — please try again in a moment.';

  // Override at build time: flutter run --dart-define=API_BASE_URL=https://your-host/api
  static const _defaultBaseUrl = String.fromEnvironment('API_BASE_URL', defaultValue: 'http://localhost:3001/api');

  static String apiBaseUrl = _defaultBaseUrl;
  static String? _token;
  static String? _refreshToken;
  static Future<bool?>? _refreshing;
  static Map<String, dynamic>? currentUser;

  static final ValueNotifier<bool> serverConnectedNotifier = ValueNotifier<bool>(false);
  static final ValueNotifier<int> sessionExpiredNotifier = ValueNotifier<int>(0);

  static const MethodChannel _filePickerChannel = MethodChannel('trusttrace/file_picker');

  static const _kBaseUrl = 'api_base_url';
  static const _kBaseUrlBuild = 'api_base_url_build_default';
  static const _kToken = 'session_token';
  static const _kRefresh = 'session_refresh_token';
  static const _kUser = 'session_user';
  static const _kDashboard = 'dashboard_cache';
  static const _kIssuerDid = 'issuer_did_document';
  static const _kKeyRegistry = 'institution_key_registry';
  static const _kTheme = 'theme_mode';
  static const _kDevToken = 'developer_token';

  /// Presenter tools: set while developer mode is unlocked. Survives sign-out.
  static final ValueNotifier<String?> developerTokenNotifier = ValueNotifier<String?>(null);

  static String get webOrigin => apiBaseUrl.replaceFirst(RegExp(r'/api/?$'), '');

  // ---------------------------------------------------------------------------
  // Booth mode (exhibition demo): the server reports its current Wi-Fi
  // addresses (GET /api/network). QR codes use the IP link (opens on every
  // phone), and when the Mac changes network the app tries the other known
  // addresses by itself (its Bonjour name, e.g. http://my-mac.local:3101,
  // stays the same everywhere). Only addresses the server itself reported, or
  // the build's default, are ever tried.
  // ---------------------------------------------------------------------------
  static const _kBoothServers = 'booth_servers';
  static String? _boothOrigin;
  static DateTime? _lastServerProbe;

  /// Origin for QR codes and share links that other people's phones open.
  static String get shareOrigin => _boothOrigin ?? webOrigin;

  static List<String> get knownServers {
    final raw = LocalStore.getString(_kBoothServers);
    if (raw == null) return const [];
    try {
      final list = (jsonDecode(raw) as List).map((e) => e.toString()).toList();
      return {...list, _defaultBaseUrl}.toList();
    } catch (_) {
      return const [];
    }
  }

  static Future<void> refreshNetworkInfo() async {
    try {
      final res = await http.get(Uri.parse('$apiBaseUrl/network')).timeout(const Duration(seconds: 4));
      if (res.statusCode != 200) return;
      final info = jsonDecode(res.body);
      if (info is! Map || info['lan'] != true) {
        _boothOrigin = null;
        await LocalStore.setString(_kBoothServers, null);
        return;
      }
      final preferred = info['preferred']?.toString();
      _boothOrigin = preferred != null && preferred.startsWith('http') ? preferred : null;
      final origins = <String>[
        if (info['name'] is String) info['name'] as String,
        if (info['public'] is String) info['public'] as String,
        ...((info['urls'] as List?) ?? const []).map((e) => e.toString()),
      ].where((o) => RegExp(r'^https?://[^/\s]+$').hasMatch(o));
      final servers = {apiBaseUrl, ...origins.map((o) => '$o/api')}.toList();
      await LocalStore.setString(_kBoothServers, jsonEncode(servers));
    } catch (_) {
      // keep what we had
    }
  }

  /// After a network error: tries the other addresses this server reported
  /// (at most every 15 s). True when the app switched to one that answers.
  static Future<bool> _switchToReachableServer() async {
    final candidates = knownServers.where((u) => u != apiBaseUrl).toList();
    if (candidates.isEmpty) return false;
    final now = DateTime.now();
    if (_lastServerProbe != null && now.difference(_lastServerProbe!) < const Duration(seconds: 15)) return false;
    _lastServerProbe = now;
    final answers = await Future.wait(candidates.map((base) async {
      try {
        final r = await http.get(Uri.parse('$base/network')).timeout(const Duration(seconds: 3));
        return r.statusCode == 200;
      } catch (_) {
        return false;
      }
    }));
    final i = answers.indexOf(true);
    if (i < 0) return false;
    apiBaseUrl = candidates[i];
    unawaited(refreshNetworkInfo());
    return true;
  }

  @visibleForTesting
  static void resetBoothStateForTest() {
    _boothOrigin = null;
    _lastServerProbe = null;
  }
  static bool get isSignedIn => _token != null && currentUser != null;

  // ---------------------------------------------------------------------------
  // Startup & settings
  // ---------------------------------------------------------------------------
  static Future<void> init() async {
    await LocalStore.init();
    // A server address typed into the app wins, but only for the build it was
    // typed in. A new `flutter run --dart-define=API_BASE_URL=…` (say, after the
    // Mac's Wi-Fi address changed) must not be silently overridden by an old
    // address — that left the app showing cached data and Google sign-in
    // without its settings.
    final saved = LocalStore.getString(_kBaseUrl);
    if (saved != null && LocalStore.getString(_kBaseUrlBuild) == _defaultBaseUrl) {
      apiBaseUrl = saved;
    } else {
      apiBaseUrl = _defaultBaseUrl;
      if (saved != null) {
        await LocalStore.setString(_kBaseUrl, null);
        await LocalStore.setString(_kBaseUrlBuild, null);
      }
    }
    _token = LocalStore.getString(_kToken);
    _refreshToken = LocalStore.getString(_kRefresh);
    developerTokenNotifier.value = LocalStore.getString(_kDevToken);
    currentUser = LocalStore.getJson(_kUser);
    // Accounts cached by an older version may hold obsolete wallet secrets
    // (removed in Stage 5): drop them from the device.
    if (currentUser != null && walletSecretFields.any(currentUser!.containsKey)) {
      currentUser = withoutWalletSecrets(currentUser!);
      await LocalStore.setJson(_kUser, currentUser);
    }
    if (_token == null) currentUser = null;
    final theme = LocalStore.getString(_kTheme);
    TrustTraceTheme.themeModeNotifier.value = switch (theme) {
      'light' => ThemeMode.light,
      'dark' => ThemeMode.dark,
      _ => ThemeMode.system,
    };
    TrustTraceTheme.themeModeNotifier.addListener(() {
      LocalStore.setString(_kTheme, TrustTraceTheme.themeModeNotifier.value.name);
    });
  }

  static Future<void> setServerUrl(String raw) async {
    var clean = raw.trim().replaceAll(RegExp(r'/+$'), '');
    if (clean.isEmpty) clean = _defaultBaseUrl;
    if (!clean.startsWith('http://') && !clean.startsWith('https://')) clean = 'http://$clean';
    if (!clean.endsWith('/api')) clean = '$clean/api';
    apiBaseUrl = clean;
    await LocalStore.setString(_kBaseUrl, clean);
    await LocalStore.setString(_kBaseUrlBuild, _defaultBaseUrl);
    _boothOrigin = null;
    _lastServerProbe = null;
  }

  static Future<void> _saveSession(String? token, Map<String, dynamic>? user, {String? refreshToken}) async {
    _token = token;
    currentUser = user == null ? null : withoutWalletSecrets(_normalizeUser(user));
    await LocalStore.setString(_kToken, token);
    await LocalStore.setJson(_kUser, currentUser);
    if (token == null) {
      _refreshToken = null;
      await LocalStore.setString(_kRefresh, null);
    } else if (refreshToken != null) {
      _refreshToken = refreshToken;
      await LocalStore.setString(_kRefresh, refreshToken);
    }
  }

  @visibleForTesting
  static Future<void> debugSetSession(String? token, Map<String, dynamic>? user, {String? refreshToken}) =>
      _saveSession(token, user, refreshToken: refreshToken);

  @visibleForTesting
  static String? get debugToken => _token;

  /// Signs out here and ends the session on the server.
  static Future<void> signOut() async {
    final refresh = _refreshToken;
    final token = _token;
    await _saveSession(null, null);
    await LocalStore.setJson(_kDashboard, null);
    if (refresh != null || token != null) {
      unawaited(http
          .post(Uri.parse('$apiBaseUrl/auth/logout'),
              headers: {'Content-Type': 'application/json', if (token != null) 'Authorization': 'Bearer $token'},
              body: jsonEncode({'refreshToken': refresh}))
          .timeout(const Duration(seconds: 6))
          .then((_) {}, onError: (_) {}));
    }
  }

  // ---------------------------------------------------------------------------
  // Session refresh. Access tokens last ~2 hours. Shortly before expiry, and
  // after any 401 marked SESSION_EXPIRED, the refresh token buys a new pair and
  // the request is retried once. If the session is over, the app returns to the
  // sign-in screen with a "Session expired" message — never a dead button.
  // ---------------------------------------------------------------------------
  static int _tokenExpiry(String token) {
    try {
      final body = utf8.decode(base64Url.decode(base64Url.normalize(token.split('.')[1])));
      final exp = (jsonDecode(body) as Map)['exp'];
      return exp is num ? exp.toInt() : 0;
    } catch (_) {
      return 0;
    }
  }

  static bool _expiresSoon(String token) => _tokenExpiry(token) - 90 < DateTime.now().millisecondsSinceEpoch ~/ 1000;

  /// true: refreshed. false: session is over. null: server unreachable.
  static Future<bool?> refreshSession() => _refreshing ??= _doRefresh().whenComplete(() => _refreshing = null);

  static Future<bool?> _doRefresh() async {
    final refresh = _refreshToken;
    if (refresh == null) return false;
    try {
      final res = await http
          .post(Uri.parse('$apiBaseUrl/auth/refresh'),
              headers: {
                'Content-Type': 'application/json',
                if (developerTokenNotifier.value != null) 'x-developer-token': developerTokenNotifier.value!,
              },
              body: jsonEncode({'refreshToken': refresh}))
          .timeout(const Duration(seconds: 20));
      if (res.statusCode == 401 || res.statusCode == 403) return false;
      if (res.statusCode < 200 || res.statusCode >= 300) return null;
      final data = jsonDecode(res.body) as Map;
      final user = data['user'] is Map ? Map<String, dynamic>.from(data['user'] as Map) : currentUser;
      await _saveSession(data['token'].toString(), user, refreshToken: data['refreshToken']?.toString());
      return true;
    } catch (_) {
      return null;
    }
  }

  static Future<void> _expireSession() async {
    if (_token == null && _refreshToken == null) return;
    await _saveSession(null, currentUser);
    sessionExpiredNotifier.value++;
  }

  static Map<String, dynamic> _normalizeUser(Map<String, dynamic> raw) {
    final u = Map<String, dynamic>.from(raw);
    u['role'] = TrustTraceTheme.normalizeRole(u['role']);
    u['name'] = u['name'] ?? u['fullName'] ?? 'User';
    return u;
  }

  // ---------------------------------------------------------------------------
  // HTTP
  // ---------------------------------------------------------------------------
  static Future<ApiResult> _request(
    String method,
    String path, {
    Map<String, dynamic>? body,
    Duration timeout = const Duration(seconds: 12),
  }) async {
    if (_token != null && _refreshToken != null && _expiresSoon(_token!)) {
      if (await refreshSession() == false) await _expireSession();
    }
    var res = await _send(method, path, body, timeout);
    if (_token != null && res.status == 401 && res.data['code'] == 'SESSION_EXPIRED') {
      final refreshed = await refreshSession();
      if (refreshed == true) res = await _send(method, path, body, timeout);
      if (refreshed == false || (refreshed == true && res.status == 401 && res.data['code'] == 'SESSION_EXPIRED')) {
        await _expireSession();
      }
    }
    return res;
  }

  static Future<ApiResult> _send(String method, String path, Map<String, dynamic>? body, Duration timeout) async {
    final headers = <String, String>{
      'Content-Type': 'application/json',
      if (_token != null) 'Authorization': 'Bearer $_token',
      if (developerTokenNotifier.value != null) 'x-developer-token': developerTokenNotifier.value!,
    };
    final uri = Uri.parse('$apiBaseUrl$path');
    final encoded = body == null ? null : jsonEncode(body);
    try {
      final http.Response res = await switch (method) {
        'POST' => http.post(uri, headers: headers, body: encoded),
        'PUT' => http.put(uri, headers: headers, body: encoded),
        'PATCH' => http.patch(uri, headers: headers, body: encoded),
        'DELETE' => http.delete(uri, headers: headers, body: encoded),
        _ => http.get(uri, headers: headers),
      }
          .timeout(timeout);
      serverConnectedNotifier.value = true;
      Map<String, dynamic> data = {};
      try {
        final decoded = jsonDecode(res.body);
        if (decoded is Map) data = Map<String, dynamic>.from(decoded);
      } catch (_) {}
      return ApiResult(res.statusCode, data);
    } on TimeoutException {
      return const ApiResult(0, {}, offline: true, timedOut: true);
    } catch (_) {
      if (await _switchToReachableServer()) return _send(method, path, body, timeout);
      serverConnectedNotifier.value = false;
      return const ApiResult(0, {}, offline: true);
    }
  }

  static Future<ApiResult> _authCall(String path, Map<String, dynamic> body) async {
    final res = await _request('POST', path, body: body);
    if (res.ok && res.data['token'] != null && res.data['user'] is Map) {
      await _saveSession(res.data['token'].toString(), Map<String, dynamic>.from(res.data['user'] as Map),
          refreshToken: res.data['refreshToken']?.toString());
      if (res.data['developerToken'] != null) await setDeveloperToken(res.data['developerToken'].toString());
    }
    return res;
  }

  static Future<void> setDeveloperToken(String? token) async {
    developerTokenNotifier.value = token;
    await LocalStore.setString(_kDevToken, token);
  }

  // ---------------------------------------------------------------------------
  // Auth & profile
  // ---------------------------------------------------------------------------
  static Future<Map<String, dynamic>> providers() async {
    final res = await _request('GET', '/auth/providers', timeout: const Duration(seconds: 5));
    return res.ok ? res.data : {'google': {'enabled': false}, 'demoLogin': false, 'unreachable': true};
  }

  static Future<ApiResult> login(String email, String password) =>
      _authCall('/auth/login', {'email': email.trim(), 'password': password});

  static Future<ApiResult> register(Map<String, dynamic> payload) => _authCall('/auth/register', payload);

  // Developer mode (hidden): unlock with the server's developer key, then sign
  // in to any demo account in one tap.
  static Future<ApiResult> developerUnlock(String key) async {
    final res = await _request('POST', '/auth/developer/unlock', body: {'key': key.trim()});
    if (res.ok && res.data['developerToken'] != null) await setDeveloperToken(res.data['developerToken'].toString());
    return res;
  }

  static Future<List<Map<String, dynamic>>> demoAccounts() async {
    final res = await _request('GET', '/auth/developer/demo-accounts', timeout: const Duration(seconds: 6));
    if (res.status == 403) await setDeveloperToken(null);
    return res.ok ? credentialsOf(res.data['demoAccounts']) : [];
  }

  static Future<ApiResult> demoLoginAs(String userId) => _authCall('/auth/demo-login', {'userId': userId});

  static Future<ApiResult> submitVerificationProof(String dataUrl, String fileName) async {
    final res = await _request('POST', '/auth/verification-proof',
        body: {'verificationProof': {'dataUrl': dataUrl, 'fileName': fileName}}, timeout: const Duration(seconds: 30));
    if (res.ok && res.data['user'] is Map) await _saveSession(_token, Map<String, dynamic>.from(res.data['user'] as Map));
    return res;
  }

  static Future<ApiResult> oauthSignIn(String provider, String idToken, Map<String, dynamic> extras) =>
      _authCall('/auth/oauth/$provider', {...extras, 'idToken': idToken});

  /// Links Google to the signed-in account (proves ownership of both: the
  /// Google sign-in, plus the account's current password).
  static Future<ApiResult> linkProvider(String provider, String idToken, {required String currentPassword}) async {
    final res = await _request('POST', '/auth/link/$provider', body: {'idToken': idToken, 'currentPassword': currentPassword});
    if (res.ok && res.data['user'] is Map) await _saveSession(_token, Map<String, dynamic>.from(res.data['user'] as Map));
    return res;
  }

  /// Unlinking needs fresh proof: the current password (or a fresh Google sign-in as [idToken]).
  static Future<ApiResult> unlinkProvider(String provider, {String? currentPassword, String? idToken}) async {
    final res = await _request('DELETE', '/auth/link/$provider', body: {
      if (currentPassword != null) 'currentPassword': currentPassword,
      if (idToken != null) 'idToken': idToken,
    });
    if (res.ok && res.data['user'] is Map) await _saveSession(_token, Map<String, dynamic>.from(res.data['user'] as Map));
    return res;
  }


  static Future<ApiResult> updateProfile(Map<String, dynamic> fields) async {
    final id = currentUser?['id'];
    final res = await _request('PUT', '/auth/profile/$id', body: fields);
    if (res.ok && res.data['user'] is Map) {
      await _saveSession(_token, {...?currentUser, ...Map<String, dynamic>.from(res.data['user'] as Map)});
    }
    return res;
  }

  /// [idToken]: a fresh Google sign-in, required to set a first password on
  /// an account that signs in only with Google.
  static Future<ApiResult> changePassword(String current, String next, {String? idToken}) =>
      _request('PUT', '/auth/password', body: {'currentPassword': current, 'newPassword': next, if (idToken != null) 'idToken': idToken});

  /// Asks to change the sign-in email. The server re-authenticates (current
  /// password, or a fresh Google sign-in as [idToken]) and emails a
  /// confirmation link to the new address; the old address stays active until
  /// that link is opened.
  static Future<ApiResult> requestEmailChange(String email, {String? currentPassword, String? idToken}) async {
    final res = await _request('POST', '/auth/email-change', body: {
      'email': email,
      if (currentPassword != null) 'currentPassword': currentPassword,
      if (idToken != null) 'idToken': idToken,
    });
    if (res.ok && res.data['user'] is Map) {
      await _saveSession(_token, {...?currentUser, ...Map<String, dynamic>.from(res.data['user'] as Map)});
    }
    return res;
  }

  static Future<ApiResult> cancelEmailChange() async {
    final res = await _request('DELETE', '/auth/email-change');
    if (res.ok && res.data['user'] is Map) {
      await _saveSession(_token, {...?currentUser, ...Map<String, dynamic>.from(res.data['user'] as Map)});
    }
    return res;
  }

  static Future<ApiResult> deleteAccount() async {
    final res = await _request('DELETE', '/auth/account/${currentUser?['id']}');
    if (res.ok) await signOut();
    return res;
  }

  // ---------------------------------------------------------------------------
  // Dashboard data (cached for offline use)
  // ---------------------------------------------------------------------------
  static Future<Map<String, dynamic>> fetchAllData() async {
    final res = await _request('GET', '/users');
    if (res.ok) {
      if (res.data['me'] is Map) {
        await _saveSession(_token, Map<String, dynamic>.from(res.data['me'] as Map));
      } else if (_token != null) {
        await _expireSession();
      }
      await LocalStore.setJson(_kDashboard, res.data);
      unawaited(refreshIssuerDid());
      unawaited(refreshKeyRegistry());
      unawaited(refreshNetworkInfo());
      return {...res.data, 'offline': false};
    }
    final cached = LocalStore.getJson(_kDashboard) ?? {};
    return {...cached, 'offline': true};
  }

  static List<Map<String, dynamic>> listOf(dynamic raw) =>
      raw is List ? raw.map((e) => _normalizeUser(Map<String, dynamic>.from(e as Map))).toList() : [];

  static List<Map<String, dynamic>> credentialsOf(dynamic raw) =>
      raw is List ? raw.map((e) => Map<String, dynamic>.from(e as Map)).toList() : [];

  // ---------------------------------------------------------------------------
  // Issuer key (for offline verification)
  // ---------------------------------------------------------------------------
  static Future<void> refreshIssuerDid() async {
    final res = await _request('GET', '/did/issuer', timeout: const Duration(seconds: 6));
    if (res.ok && res.data['didDocument'] is Map) {
      await LocalStore.setJson(_kIssuerDid, Map<String, dynamic>.from(res.data['didDocument'] as Map));
    }
  }

  static EcPoint? cachedIssuerKey() => publicKeyFromDidDocument(LocalStore.getJson(_kIssuerDid));

  /// Every institution's public keys (current and historical) plus the legacy
  /// registrar key — cached so Offline QR codes can be checked with no connection.
  static Future<bool> refreshKeyRegistry() async {
    final res = await _request('GET', '/did/registry', timeout: const Duration(seconds: 8));
    if (res.ok && res.data['institutions'] is List) {
      await LocalStore.setJson(_kKeyRegistry, res.data);
      if (res.data['legacy'] is Map) await LocalStore.setJson(_kIssuerDid, Map<String, dynamic>.from(res.data['legacy'] as Map));
      return true;
    }
    return false;
  }

  static Map<String, dynamic>? cachedKeyRegistry() => LocalStore.getJson(_kKeyRegistry);

  /// Live registry status of Offline-QR credentials (id + hash only; sent
  /// without the session, and the answer names nobody).
  static Future<ApiResult> verifyStatus(List<Map<String, String>> credentials) async {
    try {
      final res = await http
          .post(Uri.parse('$apiBaseUrl/verify/status'), headers: {'Content-Type': 'application/json'}, body: jsonEncode({'credentials': credentials}))
          .timeout(const Duration(seconds: 10));
      final decoded = jsonDecode(res.body);
      return ApiResult(res.statusCode, decoded is Map ? Map<String, dynamic>.from(decoded) : {});
    } on TimeoutException {
      return const ApiResult(0, {}, offline: true, timedOut: true);
    } catch (_) {
      return const ApiResult(0, {}, offline: true);
    }
  }

  // ---------------------------------------------------------------------------
  // Certificates & credentials
  // ---------------------------------------------------------------------------
  static Future<ApiResult> verifyUpload({
    required String fileName,
    required String base64Data,
    required String mimeType,
    Map<String, dynamic>? geometry,
  }) =>
      _request('POST', '/certificates/verify-upload',
          body: {
            'fileBase64': base64Data,
            'fileName': fileName,
            'mimeType': mimeType,
            'clientPixelMetrics': geometry,
          },
          timeout: const Duration(seconds: 45));

  static Future<ApiResult> issueCredential(Map<String, dynamic> body) =>
      _request('POST', '/credentials/issue', body: body, timeout: const Duration(seconds: 20));

  static Future<ApiResult> togglePrivacy(String credId, bool isPublic) =>
      _request('PATCH', '/credentials/$credId/privacy', body: {'isPublic': isPublic});

  static Future<ApiResult> toggleTalentVisibility(String userId, bool visible) =>
      _request('PATCH', '/users/$userId/talent-visibility', body: {'visibleInTalentSearch': visible});

  static Future<ApiResult> deleteCredential(String credId) => _request('DELETE', '/credentials/$credId');

  static Future<ApiResult> approveMint(String credId) => _request('POST', '/credentials/$credId/approve-mint', body: {});

  /// A registrar's recorded review decision ('approve' / 'reject' with a reason),
  /// as the student's institution or as the event organiser.
  static Future<ApiResult> reviewDecision(String credId, String decision, String reason) =>
      _request('POST', '/credentials/$credId/review', body: {'decision': decision, 'reason': reason});

  static Future<ApiResult> revokeCredential(String credId) =>
      _request('POST', '/credentials/$credId/revoke', body: {'reason': 'Revoked by the registrar.'});

  // ---------------------------------------------------------------------------
  // Account verification queue (registrar)
  // ---------------------------------------------------------------------------
  static Future<ApiResult> reviewAccess(String userId, String decision, {String note = ''}) =>
      _request('POST', '/admin/access-requests/$userId/decision', body: {'decision': decision, 'note': note});

  static Future<Map<String, dynamic>?> accessProof(String userId) async {
    final res = await _request('GET', '/admin/access-requests/$userId/proof', timeout: const Duration(seconds: 20));
    return res.ok && res.data['proof'] is Map ? Map<String, dynamic>.from(res.data['proof'] as Map) : null;
  }

  static Future<ApiResult> verifyLookup(String lookup, {bool legacyPortfolio = false}) => _request('POST', '/verify',
      body: {'candidateLookup': lookup, if (legacyPortfolio) 'legacyPortfolio': true}, timeout: const Duration(seconds: 20));

  /// Checks a whole credential file (e.g. from a JSON QR) against the registry.
  static Future<ApiResult> verifyPresented(Map<String, dynamic> vc) =>
      _request('POST', '/verify', body: {'rawVcJson': vc}, timeout: const Duration(seconds: 20));

  /// Approved institutions for sign-up (IPTA or IPTS).
  static Future<List<Map<String, dynamic>>> institutions(String category) async {
    final res = await _request('GET', '/institutions?category=$category', timeout: const Duration(seconds: 15));
    return res.ok ? listOf(res.data['institutions']) : <Map<String, dynamic>>[];
  }

  /// A 30-day share link for the signed-in student's portfolio or one credential.
  static Future<ApiResult> createShareLink({String? credentialId}) => _request('POST', '/share-links',
      body: credentialId == null ? {'kind': 'portfolio'} : {'kind': 'credential', 'credentialId': credentialId});

  /// Talent search, filtered on the server (approved recruiters only).
  static Future<ApiResult> recruiterSearch({String q = '', String field = 'ALL', int minScore = 0}) =>
      _request('GET', '/recruiter/search?${Uri(queryParameters: {'q': q, 'field': field, 'minScore': '$minScore'}).query}');

  // ---------------------------------------------------------------------------
  // Recruiter shortlist
  // ---------------------------------------------------------------------------
  static Future<List<Map<String, dynamic>>> getRecruiterShortlist(String recruiterId) async {
    final res = await _request('GET', '/recruiter/$recruiterId/shortlist');
    if (res.ok) return credentialsOf(res.data['shortlist']);
    final cached = LocalStore.getJson(_kDashboard)?['recruiterShortlists'];
    return cached is Map ? credentialsOf(cached[recruiterId]) : [];
  }

  static Future<ApiResult> saveToRecruiterShortlist(String recruiterId, String studentUserId, {String status = 'Shortlisted'}) =>
      _request('POST', '/recruiter/$recruiterId/shortlist', body: {'studentUserId': studentUserId, 'status': status});

  static Future<ApiResult> removeFromRecruiterShortlist(String recruiterId, String studentUserId) =>
      _request('DELETE', '/recruiter/$recruiterId/shortlist/$studentUserId');

  // ---------------------------------------------------------------------------
  // Original certificate files (Stage 4). Same rules as the website: the
  // server decides who may see a file and returns a 2-minute viewing grant;
  // the file is fetched with the session and the grant in headers (never in a
  // URL) and kept in memory only. Nothing is cached on the device.
  // ---------------------------------------------------------------------------
  static Future<OriginalFileResult> fetchOriginal(String credentialId) async {
    final meta = await _request('GET', '/credentials/${Uri.encodeComponent(credentialId)}/original');
    if (!meta.ok) return OriginalFileResult(error: meta.error);
    final access = meta.data['access'];
    final contentPath = access is Map ? '${access['contentPath'] ?? ''}' : '';
    final grant = access is Map ? '${access['grant'] ?? ''}' : '';
    if (contentPath.isEmpty || grant.isEmpty) return const OriginalFileResult(error: 'The original certificate is not available.');
    final uri = Uri.parse('$webOrigin$contentPath');
    try {
      final res = await http.get(uri, headers: {
        if (_token != null) 'Authorization': 'Bearer $_token',
        'X-Original-Grant': grant,
      }).timeout(const Duration(seconds: 60));
      if (res.statusCode != 200) {
        String? message;
        try {
          final decoded = jsonDecode(res.body);
          if (decoded is Map) message = decoded['error']?.toString();
        } catch (_) {}
        return OriginalFileResult(error: message ?? 'Could not open the original (${res.statusCode}).');
      }
      final original = meta.data['original'] is Map ? Map<String, dynamic>.from(meta.data['original'] as Map) : <String, dynamic>{};
      return OriginalFileResult(bytes: res.bodyBytes, original: original, viewerRole: '${meta.data['viewerRole'] ?? ''}');
    } on TimeoutException {
      return const OriginalFileResult(error: timeoutMessage);
    } catch (_) {
      return const OriginalFileResult(error: offlineMessage);
    }
  }

  static Future<ApiResult> setOriginalSharing(String credentialId, bool shared) =>
      _request('PATCH', '/credentials/${Uri.encodeComponent(credentialId)}/original/sharing', body: {'shared': shared});

  /// PDF pages rendered by the platform (iOS PDFKit) as PNG images, or null
  /// where no PDF renderer is available (then the app says so).
  static Future<List<Uint8List>?> renderPdfPages(Uint8List pdf) async {
    try {
      final res = await _filePickerChannel.invokeMethod<dynamic>('renderPdfPages', {'data': pdf, 'maxPages': 20});
      if (res is List) return res.whereType<Uint8List>().toList();
    } catch (_) {}
    return null;
  }

  // ---------------------------------------------------------------------------
  // Native pickers (ios/Runner/AppDelegate.swift)
  // ---------------------------------------------------------------------------
  static Future<Map<String, dynamic>?> _pick(String method) async {
    try {
      final res = await _filePickerChannel.invokeMethod<dynamic>(method);
      if (res is Map) return Map<String, dynamic>.from(res);
    } catch (_) {}
    return null;
  }

  static Future<Map<String, dynamic>?> pickFromCamera() => _pick('pickFromCamera');
  static Future<Map<String, dynamic>?> pickFromGallery() => _pick('pickFromGallery');
  static Future<Map<String, dynamic>?> pickFromFiles() => _pick('pickFromFiles');
}
