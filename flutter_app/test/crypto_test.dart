import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:trusttrace_mobile/core/credential_v2.dart';
import 'package:trusttrace_mobile/core/p256.dart';
import 'package:trusttrace_mobile/core/portfolio_qr.dart';
import 'package:trusttrace_mobile/services/verification_service.dart';

Map<String, dynamic> _json(String path) => Map<String, dynamic>.from(jsonDecode(File(path).readAsStringSync()) as Map);
Map<String, dynamic> _clone(Map<String, dynamic> m) => Map<String, dynamic>.from(jsonDecode(jsonEncode(m)) as Map);

void main() {
  const dir = String.fromEnvironment('FIXTURES', defaultValue: 'test/fixtures');

  group('legacy credentials (pre-Stage 5, shared registrar key)', () {
    final users = _json('$dir/users.json');
    final key = publicKeyFromDidDocument(Map<String, dynamic>.from(_json('$dir/did.json')['didDocument'] as Map));

    test('still verify under the legacy rules; tampering fails', () {
      final creds = (users['credentials'] as List).map((c) => Map<String, dynamic>.from(c as Map)).toList();
      expect(creds, isNotEmpty);
      for (final c in creds) {
        expect(verifyStoredCredential(c, key), isTrue);
        final t = _clone(c);
        t['verifiableCredential']['credentialSubject']['masteryScore'] = 99;
        expect(verifyStoredCredential(t, key), isFalse);
        // And they are labelled legacy.
        expect(checkCredentialSignature(c['verifiableCredential'], KeyRegistry(const {}, key)).legacy, isTrue);
      }
    });

    test('the retired #tt1 Offline QR is recognised (and refused by the verifier)', () {
      expect(isRetiredOfflineQr(File('$dir/qr_url.txt').readAsStringSync()), isTrue);
      expect(decodeOfflineQr(File('$dir/qr_url.txt').readAsStringSync()), isNull);
    });
  });

  group('Credential v2 (server-signed fixtures, scripts/gen-credential-v2-fixtures.mjs)', () {
    final registry = KeyRegistry.fromJson(_json('$dir/v2/registry.json'));
    final creds = (jsonDecode(File('$dir/v2/credentials.json').readAsStringSync()) as List).map((c) => Map<String, dynamic>.from(c as Map)).toList();

    test('canonicalization is byte-identical to the JavaScript implementation (incl. Unicode, quotes, key order)', () {
      for (final v in (jsonDecode(File('$dir/v2/canonical_vectors.json').readAsStringSync()) as List)) {
        final canonical = canonicalize(v['input']);
        expect(canonical, v['canonical']);
        expect(sha256.convert(utf8.encode(canonical)).toString(), v['sha256']);
      }
    });

    test('institution signatures verify, with the same hash the server recorded', () {
      expect(creds, hasLength(2));
      for (final c in creds) {
        final check = checkCredentialSignature(c['verifiableCredential'], registry);
        expect(check.valid, isTrue);
        expect(check.legacy, isFalse);
        expect(check.hash, c['credentialHash']);
        expect(check.keyId, matches(RegExp(r'^did:trusttrace:institution:ipta901#key-1$')));
      }
    });

    test('any change to a signed field, a missing or extra field, or a foreign key fails', () {
      final vc = Map<String, dynamic>.from(creds.first['verifiableCredential'] as Map);
      final mutations = <void Function(Map<String, dynamic>)>[
        (m) => m['credentialSubject']['achievement']['title'] = 'Something else',
        (m) => m['credentialSubject']['achievement']['masteryScore'] = 99,
        (m) => m['credentialSubject']['event']['organiser'] = null,
        (m) => m['validFrom'] = '2026-03-15T00:00:00.000Z',
        (m) => m['issuer']['name'] = 'Another University',
        (m) => (m['credentialSubject']['achievement'] as Map).remove('result'),
        (m) => m['credentialSubject']['name'] = 'Added Name',
        (m) => m['credentialSubject']['id'] = 'did:trusttrace:subject:${'0' * 32}',
        (m) => m['verificationMethod'] = 'did:trusttrace:institution:ipta901#key-2',
      ];
      for (final mutate in mutations) {
        final t = _clone(vc);
        mutate(t);
        expect(checkCredentialSignature(t, registry).valid, isFalse);
      }
      // A registry that doesn't know the key: not valid, and reported as unknown.
      expect(checkCredentialSignature(vc, const KeyRegistry({}, null)).keyUnknown, isTrue);
    });

    test('the web-built Offline QR verifies in Dart and contains no personal identifiers', () {
      final url = File('$dir/v2/offline_qr_url.txt').readAsStringSync();
      expect(url, startsWith('https://trusttrace.example/verify#tt2='));
      final payload = decodeOfflineQr(url)!;
      expect(payload['c'], hasLength(2));
      for (final c in payload['c'] as List) {
        final vc = expandCredentialV2(Map<String, dynamic>.from(c as Map));
        expect(checkCredentialSignature(vc, registry).valid, isTrue);
        expect(c.keys.toSet().intersection({'n', 'name', 'studentId', 'email', 'did'}), isEmpty);
      }
    });

    test('a Dart-built Offline QR round-trips to the same signed credentials', () {
      final qr = buildOfflineQr(creds, 'https://x.example');
      expect(qr.count, 2);
      expect(qr.url.length, lessThanOrEqualTo(offlineQrMaxUrl));
      final payload = decodeOfflineQr(qr.url)!;
      for (final c in payload['c'] as List) {
        final vc = expandCredentialV2(Map<String, dynamic>.from(c as Map));
        final original = creds.firstWhere((x) => x['id'] == c['i'])['verifiableCredential'] as Map;
        expect(canonicalCredentialV2(vc), canonicalCredentialV2(original));
        expect(checkCredentialSignature(vc, registry).valid, isTrue);
      }
    });
  });
}
