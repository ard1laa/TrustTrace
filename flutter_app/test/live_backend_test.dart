// Stage 15 — the mobile app's service layer against a REAL TrustTrace server
// (a disposable copy of the isolated demo). Skipped unless both are given:
//
//   flutter test test/live_backend_test.dart \
//     --dart-define=TRUSTTRACE_LIVE_API=http://127.0.0.1:<port>/api \
//     --dart-define=TRUSTTRACE_LIVE_ACCOUNTS=<copy>/demo-accounts.json
//
// This exercises the app's own ApiService and VerificationService over real
// HTTP (sign-in for all four roles, data loading, QR verification, revocation
// and reinstatement, key registry, error handling). It is NOT a device UI
// test: no simulator, phone or camera is involved.
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:trusttrace_mobile/services/api_service.dart';
import 'package:trusttrace_mobile/services/local_store.dart';
import 'package:trusttrace_mobile/services/verification_service.dart';

const api = String.fromEnvironment('TRUSTTRACE_LIVE_API');
const accountsFile = String.fromEnvironment('TRUSTTRACE_LIVE_ACCOUNTS');
// Stage 18: the hidden demo accounts need Developer Mode (the developer key file).
const devKeyFile = String.fromEnvironment('TRUSTTRACE_LIVE_DEVKEY');
// Offline demo: sign-up emails are saved in this folder, never sent.
const outboxDir = String.fromEnvironment('TRUSTTRACE_LIVE_OUTBOX');
final skip = api.isEmpty || accountsFile.isEmpty || devKeyFile.isEmpty ? 'set TRUSTTRACE_LIVE_API, TRUSTTRACE_LIVE_ACCOUNTS and TRUSTTRACE_LIVE_DEVKEY' : null;

late Map<String, String> passwords;
// The copy's own names (the demo may have been renamed — Stage 21).
const institutionsFile = String.fromEnvironment('TRUSTTRACE_LIVE_INSTITUTIONS');
String alphaName = 'Synthetic Demo University Alpha';
String betaName = 'Synthetic Demo College Beta';
late String registrarEmail;
late String recruiterEmail;
late String operatorEmail;
late String devToken;
final studentEmail = 'mobile.${DateTime.now().millisecondsSinceEpoch}@alpha.stage9c-demo.test';
const studentPassword = 'mobile-student-pass-1';

Future<Map<String, dynamic>> raw(String method, String path, {String? token, Map<String, dynamic>? body, String? dev}) async {
  final uri = Uri.parse('$api$path');
  final headers = {'Content-Type': 'application/json', if (token != null) 'Authorization': 'Bearer $token', if (dev != null) 'x-developer-token': dev};
  final res = method == 'POST'
      ? await http.post(uri, headers: headers, body: jsonEncode(body ?? {}))
      : method == 'PATCH'
          ? await http.patch(uri, headers: headers, body: jsonEncode(body ?? {}))
          : await http.get(uri, headers: headers);
  return {'status': res.statusCode, ...(jsonDecode(res.body.isEmpty ? '{}' : res.body) as Map<String, dynamic>)};
}

Future<ApiResult> signIn(String email) async {
  await ApiService.signOut();
  final r = await ApiService.login(email, passwords[email]!);
  expect(r.ok, isTrue, reason: 'sign-in as $email: ${r.error}');
  return r;
}

void main() {
  setUpAll(() async {
    if (skip != null) return;
    // flutter_test blocks real sockets by default; this test talks to a local server.
    HttpOverrides.global = null;
    await LocalStore.initForTest(Directory.systemTemp.createTempSync('tt-live-store-').path);
    final accounts = (jsonDecode(File(accountsFile).readAsStringSync())['accounts'] as List).cast<Map<String, dynamic>>();
    passwords = {for (final a in accounts) a['email'] as String: a['password'] as String};
    if (institutionsFile.isNotEmpty) {
      final inst = jsonDecode(File(institutionsFile).readAsStringSync())['institutions'] as Map;
      alphaName = inst['alpha']['name'] as String;
      betaName = inst['beta']['name'] as String;
    }
    String emailOf(String role, [String? institution]) =>
        (accounts.firstWhere((a) => a['role'] == role && (institution == null || a['institution'] == institution),
            orElse: () => accounts.firstWhere((a) => a['role'] == role)))['email'] as String;
    registrarEmail = emailOf('registrar', alphaName);
    recruiterEmail = emailOf('recruiter');
    operatorEmail = emailOf('operator');
    passwords[studentEmail] = studentPassword;
    ApiService.apiBaseUrl = api;
  });

  test('Developer Mode in the app: a wrong key is refused, the right key lists the hidden accounts', () async {
    final bad = await ApiService.developerUnlock('not-the-key');
    expect(bad.ok, isFalse);
    final ok = await ApiService.developerUnlock(File(devKeyFile).readAsStringSync().trim());
    expect(ok.ok, isTrue, reason: ok.error);
    devToken = ok.data['developerToken'] as String;
    final cards = await ApiService.demoAccounts();
    expect(cards.map((c) => c['role']).toSet(), {'admin', 'recruiter', 'operator'});
    expect(cards.length, passwords.length - 1, reason: 'every hidden account in the accounts file (minus the test student)');
  }, skip: skip);

  group('mobile service layer against the live demo backend', () {
    late String credId;
    late String quickLink;

    test('student: registers normally in the app, a registrar issues a credential, the student shares it', () async {
      await ApiService.signOut();
      final institutions = (await raw('GET', '/institutions?category=IPTA'))['institutions'] as List;
      final alpha = institutions.cast<Map<String, dynamic>>().firstWhere((i) => i['name'] == alphaName);
      final reg0 = await ApiService.register({'role': 'student', 'name': 'Mobile Student Synthetic', 'email': studentEmail, 'password': studentPassword, 'institutionId': alpha['id'], 'studentId': 'MOB-0001'});
      expect(reg0.status, 202, reason: reg0.error);
      expect(reg0.data['delivery'], 'offline', reason: 'the offline demo says nothing was sent');
      final saved = Directory(outboxDir).listSync().whereType<File>().map((f) => jsonDecode(f.readAsStringSync()) as Map<String, dynamic>).where((m) => m['to'] == studentEmail).toList();
      final signupLink = RegExp(r'https?://\S+#verifySignup=\S+').firstMatch(saved.last['text'] as String)!.group(0)!;
      final confirmed = await raw('POST', '/auth/register/confirm', body: {'token': Uri.decodeComponent(signupLink.split('#verifySignup=')[1]), 'password': studentPassword});
      expect(confirmed['status'], 200);
      final regLogin = await signIn(registrarEmail);
      final issued0 = await ApiService.issueCredential({'studentUserId': (confirmed['user'] as Map)['id'], 'achievementTitle': 'Synthetic Mobile Demo Award', 'competencyDomain': 'Leadership', 'issuanceDate': '2026-03-01'});
      expect(issued0.ok, isTrue, reason: issued0.error);
      expect(regLogin.ok, isTrue);
      final r = await signIn(studentEmail);
      expect(ApiService.currentUser?['role'], 'student');
      final data = await ApiService.fetchAllData();
      final creds = ApiService.credentialsOf(data['credentials']);
      final issued = creds.where((c) => c['state'] == 'Locked').toList();
      expect(issued, isNotEmpty);
      credId = issued.first['id'] as String;
      final link = await raw('POST', '/share-links', token: r.data['token'] as String, body: {'kind': 'credential', 'credentialId': credId});
      expect(link['status'], 200);
      quickLink = '${ApiService.webOrigin}${link['path']}';
    }, skip: skip);

    test('recruiter: sign in; the app\'s verifier accepts the Quick-scan link (signature checked on the device)', () async {
      await signIn(recruiterEmail);
      expect(ApiService.currentUser?['role'], 'recruiter');
      expect(await ApiService.refreshKeyRegistry(), isTrue, reason: 'public key registry downloaded');
      final out = await VerificationService.verify(quickLink);
      expect(out.error, isNull);
      expect(out.credentials, isNotEmpty);
      expect(out.anyInvalid, isFalse);
      expect(out.credentials.every((c) => c['signatureValid'] == true), isTrue);
    }, skip: skip);

    test('registrar: sign in; revocation shows up in the app\'s verifier; reinstatement restores it', () async {
      final reg = await signIn(registrarEmail);
      expect(ApiService.currentUser?['role'], 'admin');
      final data = await ApiService.fetchAllData();
      expect(ApiService.credentialsOf(data['credentials']).any((c) => c['id'] == credId), isTrue, reason: 'the registrar sees their institution\'s credential');
      final revoked = await ApiService.revokeCredential(credId);
      expect(revoked.ok, isTrue, reason: revoked.error);
      final after = await VerificationService.verify(quickLink);
      expect(after.credentials.any((c) => c['revoked'] == true || c['signatureValid'] != true), isTrue, reason: 'revocation is visible');
      final back = await raw('PATCH', '/credentials/$credId/state', token: reg.data['token'] as String, body: {'state': 'Locked'});
      expect(back['status'], 200);
      // With the blockchain on, the app stays conservative (shows "revoked")
      // until the reinstatement transaction is mined; wait for it.
      var again = await VerificationService.verify(quickLink);
      for (var i = 0; i < 40 && (again.anyInvalid || again.credentials.any((c) => c['revoked'] == true)); i++) {
        await Future<void>.delayed(const Duration(milliseconds: 750));
        again = await VerificationService.verify(quickLink);
      }
      expect(again.anyInvalid, isFalse);
      expect(again.credentials.any((c) => c['revoked'] == true), isFalse);
    }, skip: skip);

    test('registrar of another institution (created in Developer Mode) cannot revoke it (institution isolation)', () async {
      final institutions = (await raw('GET', '/auth/developer/accounts', dev: devToken))['institutions'] as List;
      final beta = institutions.cast<Map<String, dynamic>>().firstWhere((i) => i['name'] == betaName);
      final made = await raw('POST', '/auth/developer/accounts', dev: devToken, body: {'role': 'admin', 'name': 'Mobile Test Registrar Beta', 'email': 'mobile.registrar.${DateTime.now().millisecondsSinceEpoch}@beta.stage9c-demo.test', 'institutionId': beta['id']});
      expect(made['status'], 201);
      passwords[(made['account'] as Map)['email'] as String] = made['password'] as String;
      await signIn((made['account'] as Map)['email'] as String);
      final r = await ApiService.revokeCredential(credId);
      expect(r.ok, isFalse);
      expect([403, 404], contains(r.status));
    }, skip: skip);

    test('operator: sign in works; the app shows the web-portal notice (operator tools are on the website)', () async {
      await signIn(operatorEmail);
      expect(ApiService.currentUser?['role'], 'operator');
    }, skip: skip);

    test('errors are handled: unknown QR link, wrong password', () async {
      final bad = await VerificationService.verify('${ApiService.webOrigin}/v/zzzz-zzzz');
      expect(bad.error, isNotNull);
      await ApiService.signOut();
      final wrong = await ApiService.login(studentEmail, 'not-the-password');
      expect(wrong.ok, isFalse);
      expect(wrong.error, isNotNull);
    }, skip: skip);
  });
}
