import 'dart:convert';

import '../core/credential_v2.dart';
import '../core/p256.dart';
import '../core/portfolio_qr.dart';
import 'api_service.dart';

class VerificationOutcome {
  /// An Offline QR checked on this device (signatures); see [liveChecked].
  final bool offlineQr;
  /// For an Offline QR: whether the live registry status could also be checked.
  final bool liveChecked;
  /// Confirmed online, but through an older permanent link.
  final bool legacy;
  /// Some credentials carry the legacy shared-key signature: the registry, not that signature, confirms them.
  final bool legacySigningKey;
  final Map<String, dynamic> holder;
  final List<Map<String, dynamic>> credentials; // each has signatureValid + revoked (+ registryStatus for Offline QR)
  final String? error;
  const VerificationOutcome({
    this.offlineQr = false,
    this.liveChecked = false,
    this.legacy = false,
    this.legacySigningKey = false,
    this.holder = const {},
    this.credentials = const [],
    this.error,
  });

  /// Kept for older callers: an Offline QR that could not be confirmed online.
  bool get offline => offlineQr && !liveChecked;
  bool get anyInvalid => credentials.any((c) => (c['signatureValid'] != true && c['keyUnknown'] != true) || c['registryStatus'] == 'not_registered');
}

class RegistryKey {
  final EcPoint point;
  final String status;
  final String issuerDid;
  final String institutionName;
  const RegistryKey(this.point, this.status, this.issuerDid, this.institutionName);
}

/// Public keys: institutions' (current and historical) and the legacy registrar key.
class KeyRegistry {
  final Map<String, RegistryKey> keys;
  final EcPoint? legacy;
  const KeyRegistry(this.keys, this.legacy);

  factory KeyRegistry.fromJson(Map<String, dynamic>? data, {EcPoint? legacyFallback}) {
    final keys = <String, RegistryKey>{};
    for (final doc in (data?['institutions'] as List? ?? const [])) {
      if (doc is! Map) continue;
      for (final vm in (doc['verificationMethod'] as List? ?? const [])) {
        if (vm is! Map) continue;
        final point = pointFromHex('${vm['publicKeyHex'] ?? ''}');
        if (point != null) keys['${vm['id']}'] = RegistryKey(point, '${vm['trusttraceKeyStatus'] ?? ''}', '${doc['id']}', '${doc['name'] ?? ''}');
      }
    }
    final legacyDoc = data?['legacy'];
    return KeyRegistry(keys, legacyDoc is Map ? publicKeyFromDidDocument(Map<String, dynamic>.from(legacyDoc)) : legacyFallback);
  }

  bool get isEmpty => keys.isEmpty && legacy == null;
}

class SignatureResult {
  final bool valid;
  final bool legacy;
  final bool keyUnknown;
  final String? hash;
  final String? keyId;
  final String? issuerName;
  const SignatureResult(this.valid, {this.legacy = false, this.keyUnknown = false, this.hash, this.keyId, this.issuerName});
}

/// Checks a credential's SIGNATURE on this device (v2: the issuing
/// institution's key; legacy: the old shared key, labelled legacy). A valid
/// signature shows the signed data is intact and from that key — not that the
/// certificate is genuine, nor its current status.
SignatureResult checkCredentialSignature(Object? raw, KeyRegistry registry) {
  if (raw is! Map) return const SignatureResult(false);
  final vc = Map<String, dynamic>.from(raw);
  if (isCredentialV2(vc)) {
    if (validateCredentialV2(vc).isNotEmpty) return const SignatureResult(false);
    final hash = credentialV2HashHex(vc);
    final keyId = '${vc['verificationMethod']}';
    final key = registry.keys[keyId];
    if (key == null) return SignatureResult(false, keyUnknown: true, hash: '0x$hash', keyId: keyId);
    if (key.status == 'compromised' || key.issuerDid != (vc['issuer'] as Map)['id']) return SignatureResult(false, hash: '0x$hash', keyId: keyId);
    final sig = signatureHex('${(vc['proof'] as Map)['proofValue']}');
    final valid = sig != null && verifyDigest(hash, sig.$1, sig.$2, key.point);
    return SignatureResult(valid, hash: '0x$hash', keyId: keyId, issuerName: key.institutionName);
  }
  final proof = vc['proof'];
  if (proof is! Map || proof['r'] == null) return const SignatureResult(false, legacy: true);
  final check = verifyCredentialSignature(
    issuanceDate: '${vc['issuanceDate']}',
    subject: Map<String, dynamic>.from(vc['credentialSubject'] as Map),
    rHex: '${proof['r']}',
    sHex: '${proof['s']}',
    publicKey: registry.legacy,
  );
  return SignatureResult(check.valid, legacy: true, hash: check.hash);
}

/// Verifies whatever a QR or pasted link contains: a Quick-scan link (checked
/// with the server), an Offline QR (checked here, plus live status when
/// online), or a whole credential file (must match the registry exactly).
class VerificationService {
  static Future<KeyRegistry?> _registry() async {
    await ApiService.refreshKeyRegistry();
    final registry = KeyRegistry.fromJson(ApiService.cachedKeyRegistry(), legacyFallback: ApiService.cachedIssuerKey());
    return registry.isEmpty ? null : registry;
  }

  static Future<VerificationOutcome> verify(String raw) async {
    final text = raw.trim();
    if (isRetiredOfflineQr(text)) {
      return const VerificationOutcome(error: 'This is an older Offline QR format that is no longer accepted (it carried personal details). Ask the candidate for a new TrustTrace QR code.');
    }
    final registry = await _registry();
    if (registry == null) {
      return const VerificationOutcome(error: "Couldn't get the institutions' public keys to check signatures. Connect to the server once, then scan again.");
    }
    final offlinePayload = decodeOfflineQr(text);
    if (offlinePayload != null) return verifyOfflineQr(offlinePayload, registry);

    // A QR carrying a whole credential file is only accepted if the registry
    // holds exactly that credential (same rule as the website).
    final presented = _presentedCredential(text);
    if (presented != null) {
      final res = await ApiService.verifyPresented(presented);
      if (!res.ok) return VerificationOutcome(error: res.error ?? 'This credential could not be checked.');
      final registryStatus = res.data['registry'];
      if (registryStatus is Map && registryStatus['status'] != 'registered') {
        return VerificationOutcome(error: '${registryStatus['label']}. ${res.data['verification']?['reason'] ?? ''}'.trim());
      }
    }

    final res = await ApiService.verifyLookup(_lookupFrom(text));
    if (res.ok) {
      final holder = Map<String, dynamic>.from((res.data['candidate'] ?? {}) as Map);
      final creds = ApiService.credentialsOf(res.data['candidateCredentials']).map((c) {
        final check = checkCredentialSignature(c['verifiableCredential'], registry);
        final vc = c['verifiableCredential'];
        final chain = c['chain'];
        return {
          ...c,
          'signatureValid': check.valid,
          'legacySignature': check.legacy,
          'expired': _expired(vc is Map ? vc['validUntil'] : null),
          'revoked': c['state'] == 'Revoked' || (chain is Map && chain['onChainStatus'] == 'revoked'),
        };
      }).toList();
      final link = res.data['link'];
      return VerificationOutcome(
        holder: holder,
        credentials: creds,
        legacy: link is Map && link['legacy'] == true,
        legacySigningKey: creds.any((c) => c['legacySignature'] == true),
      );
    }
    if (res.timedOut) {
      return const VerificationOutcome(error: 'The server took too long to respond (slow connection, or it is starting up). Try again in a moment.');
    }
    if (res.offline) {
      return VerificationOutcome(
          error: extractShareCode(text) != null
              ? "You're offline. Quick-scan QR codes need a connection — reconnect, or ask for the Offline QR."
              : "You're offline. Reconnect and try again.");
    }
    return VerificationOutcome(error: res.error ?? 'No matching candidate was found.');
  }

  static Future<VerificationOutcome> verifyOfflineQr(Map<String, dynamic> payload, KeyRegistry registry) async {
    final creds = <Map<String, dynamic>>[];
    for (final raw in payload['c'] as List) {
      try {
        final vc = expandCredentialV2(Map<String, dynamic>.from(raw as Map));
        final a = (vc['credentialSubject'] as Map)['achievement'] as Map;
        final check = checkCredentialSignature(vc, registry);
        creds.add({
          'id': raw['i'],
          'achievementTitle': a['title'],
          'issuingOrganization': a['issuingOrganization'],
          'issuanceDate': vc['validFrom'],
          'competencyDomain': a['competencyDomain'],
          'attainedLevel': a['attainedLevel'],
          'masteryScore': a['masteryScore'],
          'achievementType': a['category'],
          'achievementResult': a['result'] ?? '',
          'requiresScoring': a['result'] != null,
          'issuerName': (vc['issuer'] as Map)['name'],
          'credentialHash': check.hash,
          'signatureValid': check.valid,
          'keyUnknown': check.keyUnknown,
          // validUntil is signed, so expiry is judged on the device too.
          'expired': _expired(vc['validUntil']),
          'validUntil': vc['validUntil'],
          'state': 'Locked',
        });
      } catch (_) {
        creds.add({'id': '', 'achievementTitle': 'Unreadable credential', 'signatureValid': false});
      }
    }
    final res = await ApiService.verifyStatus([
      for (final c in creds)
        if (c['credentialHash'] != null) {'id': '${c['id']}', 'hash': '${c['credentialHash']}'},
    ]);
    final live = res.ok && res.data['results'] is List;
    for (final c in creds) {
      if (!live) {
        c['registryStatus'] = 'unknown';
        c['revoked'] = false;
        c['unconfirmed'] = true;
        continue;
      }
      final r = (res.data['results'] as List).cast<Map>().where((x) => x['id'] == c['id']).firstOrNull;
      c['registryStatus'] = r == null
          ? 'unknown'
          : r['status'] == 'registered'
              ? (r['valid'] == true ? 'valid' : r['revoked'] == true ? 'revoked' : r['expired'] == true ? 'expired' : 'not-valid')
              : '${r['status']}';
      c['revoked'] = c['registryStatus'] == 'revoked';
      if (r?['expired'] == true) c['expired'] = true;
      // On-chain status as checked by the TrustTrace backend (never the chain directly).
      if (r?['chain'] is Map) c['chain'] = Map<String, dynamic>.from(r!['chain'] as Map);
      c['unconfirmed'] = false;
    }
    return VerificationOutcome(offlineQr: true, liveChecked: live, credentials: creds);
  }

  static bool _expired(Object? validUntil) {
    final t = validUntil is String ? DateTime.tryParse(validUntil) : null;
    return t != null && !t.isAfter(DateTime.now().toUtc());
  }

  static Map<String, dynamic>? _presentedCredential(String text) {
    if (!text.startsWith('{')) return null;
    try {
      final parsed = jsonDecode(text);
      if (parsed is Map && parsed['credentialSubject'] is Map && parsed['proof'] is Map) return Map<String, dynamic>.from(parsed);
    } catch (_) {}
    return null;
  }

  static String _lookupFrom(String text) {
    final presented = _presentedCredential(text);
    if (presented != null) return '${presented['id'] ?? ''}';
    final code = extractShareCode(text);
    if (code != null) return code;
    final uri = Uri.tryParse(text);
    if (uri != null && uri.hasScheme) {
      return uri.queryParameters['verify'] ?? uri.queryParameters['student'] ?? uri.queryParameters['did'] ?? text;
    }
    return text;
  }
}
