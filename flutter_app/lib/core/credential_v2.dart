// TrustTrace Credential v2 — canonical form, byte-identical to
// shared/credentialV2.js (docs/STAGE5.md §3). Used to check institution
// signatures on this device and to build/read the Offline QR.
import 'dart:convert';

import 'package:crypto/crypto.dart';

const v2Schema = 'trusttrace-credential-v2';
const v2Cryptosuite = 'trusttrace-ecdsa-p256-jcs-2026';
const v2Context = ['https://www.w3.org/ns/credentials/v2'];
const v2Type = ['VerifiableCredential', 'TrustTraceMicroCredential'];
const v2Status = {'type': 'TrustTraceRegistryStatus', 'statusPurpose': 'revocation'};
const credentialIdPrefix = 'urn:trusttrace:vc:';
const institutionDidPrefix = 'did:trusttrace:institution:';
const subjectDidPrefix = 'did:trusttrace:subject:';

/// Deterministic serialization: sorted keys (UTF-16 code units), no spaces,
/// whole numbers only. Strings are written exactly as JSON.stringify does for
/// the allowed character set (NFC text without control characters).
String canonicalize(Object? value) {
  if (value == null) return 'null';
  if (value is String) return jsonEncode(value);
  if (value is int) return value.toString();
  if (value is double) {
    if (value == value.roundToDouble() && value.abs() < 9007199254740992) return value.toInt().toString();
    throw const FormatException('only whole numbers are allowed');
  }
  if (value is List) return '[${value.map(canonicalize).join(',')}]';
  if (value is Map) {
    final keys = value.keys.map((k) => '$k').toList()..sort();
    return '{${keys.map((k) => '${jsonEncode(k)}:${canonicalize(value[k])}').join(',')}}';
  }
  throw FormatException('unsupported value ${value.runtimeType}');
}

bool isCredentialV2(Object? vc) => vc is Map && vc['schema'] == v2Schema;

/// The signed part (everything except proof).
Map<String, dynamic> signedPortion(Map vc) => {for (final e in vc.entries) if (e.key != 'proof') '${e.key}': e.value};

String canonicalCredentialV2(Map vc) => canonicalize(signedPortion(vc));

String credentialV2HashHex(Map vc) => sha256.convert(utf8.encode(canonicalCredentialV2(vc))).toString();

bool _keysExactly(Object? m, List<String> keys) => m is Map && m.length == keys.length && keys.every(m.containsKey);
bool _text(Object? v) => v is String && v.trim().isNotEmpty;
bool _textOrNull(Object? v) => v == null || _text(v);
final _date = RegExp(r'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$');

/// Structural check of the signed fields (missing, extra or mistyped → problems).
List<String> validateCredentialV2(Map vc) {
  final p = <String>[];
  final d = signedPortion(vc);
  if (!_keysExactly(d, ['@context', 'schema', 'id', 'type', 'issuer', 'verificationMethod', 'validFrom', 'validUntil', 'credentialSubject', 'credentialStatus'])) {
    return ['the signed fields are not the v2 field set'];
  }
  if (jsonEncode(d['@context']) != jsonEncode(v2Context) || d['schema'] != v2Schema || jsonEncode(d['type']) != jsonEncode(v2Type)) p.add('not a v2 credential');
  if (jsonEncode(d['credentialStatus']) != jsonEncode(v2Status)) p.add('credentialStatus is not the registry reference');
  if (!RegExp(r'^urn:trusttrace:vc:[a-z0-9-]{4,64}$').hasMatch('${d['id']}')) p.add('id');
  final issuer = d['issuer'];
  if (!_keysExactly(issuer, ['id', 'name']) || !RegExp(r'^did:trusttrace:institution:[a-z0-9-]{2,40}$').hasMatch('${(issuer as Map)['id']}') || !_text(issuer['name'])) {
    p.add('issuer');
  } else if (!'${d['verificationMethod']}'.startsWith('${issuer['id']}#key-')) {
    p.add('verificationMethod does not belong to the issuer');
  }
  if (!(d['validFrom'] is String && _date.hasMatch(d['validFrom'] as String))) p.add('validFrom');
  if (!(d['validUntil'] == null || (d['validUntil'] is String && _date.hasMatch(d['validUntil'] as String)))) p.add('validUntil');
  final s = d['credentialSubject'];
  if (!_keysExactly(s, ['id', 'achievement', 'event']) || !RegExp(r'^did:trusttrace:subject:[a-f0-9]{32}$').hasMatch('${(s as Map)['id']}')) {
    p.add('credentialSubject');
  } else {
    final a = s['achievement'];
    if (!_keysExactly(a, ['title', 'category', 'issuingOrganization', 'competencyDomain', 'attainedLevel', 'masteryScore', 'result', 'description'])) {
      p.add('achievement');
    } else {
      final m = a as Map;
      for (final k in ['title', 'category', 'issuingOrganization', 'competencyDomain', 'attainedLevel']) {
        if (!_text(m[k])) p.add('achievement.$k');
      }
      if (m['masteryScore'] is! int || (m['masteryScore'] as int) < 0 || (m['masteryScore'] as int) > 100) p.add('achievement.masteryScore');
      if (!_textOrNull(m['result']) || !_textOrNull(m['description'])) p.add('achievement text');
    }
    if (!_keysExactly(s['event'], ['organiser']) || !_textOrNull((s['event'] as Map)['organiser'])) p.add('event');
  }
  final proof = vc['proof'];
  if (proof is! Map || proof['type'] != 'DataIntegrityProof' || proof['cryptosuite'] != v2Cryptosuite || proof['proofValue'] is! String) {
    p.add('proof');
  } else if (proof['verificationMethod'] != d['verificationMethod']) {
    p.add('proof.verificationMethod differs from the signed verificationMethod');
  }
  return p;
}

// ---------------------------------------------------------------------------
// Offline QR compact form (same keys as shared/credentialV2.js).
// ---------------------------------------------------------------------------
String _strip(String s, String prefix) {
  if (!s.startsWith(prefix)) throw FormatException('$s does not start with $prefix');
  return s.substring(prefix.length);
}

Map<String, dynamic> compactCredentialV2(Map vc) {
  final d = signedPortion(vc);
  final issuer = d['issuer'] as Map;
  final subject = d['credentialSubject'] as Map;
  final a = subject['achievement'] as Map;
  return {
    'i': _strip('${d['id']}', credentialIdPrefix),
    'is': _strip('${issuer['id']}', institutionDidPrefix),
    'in': issuer['name'],
    'k': _strip('${d['verificationMethod']}', '${issuer['id']}#'),
    'f': d['validFrom'],
    'u': d['validUntil'],
    's': _strip('${subject['id']}', subjectDidPrefix),
    't': a['title'],
    'ca': a['category'],
    'o': a['issuingOrganization'],
    'cd': a['competencyDomain'],
    'l': a['attainedLevel'],
    'm': a['masteryScore'],
    'r': a['result'],
    'd': a['description'],
    'eo': (subject['event'] as Map)['organiser'],
    'g': (vc['proof'] as Map)['proofValue'],
  };
}

Map<String, dynamic> expandCredentialV2(Map c) {
  final issuerDid = '$institutionDidPrefix${c['is']}';
  final verificationMethod = '$issuerDid#${c['k']}';
  return {
    '@context': [...v2Context],
    'schema': v2Schema,
    'id': '$credentialIdPrefix${c['i']}',
    'type': [...v2Type],
    'issuer': {'id': issuerDid, 'name': c['in']},
    'verificationMethod': verificationMethod,
    'validFrom': c['f'],
    'validUntil': c['u'],
    'credentialSubject': {
      'id': '$subjectDidPrefix${c['s']}',
      'achievement': {
        'title': c['t'],
        'category': c['ca'],
        'issuingOrganization': c['o'],
        'competencyDomain': c['cd'],
        'attainedLevel': c['l'],
        'masteryScore': c['m'],
        'result': c['r'],
        'description': c['d'],
      },
      'event': {'organiser': c['eo']},
    },
    'credentialStatus': {...v2Status},
    'proof': {
      'type': 'DataIntegrityProof',
      'cryptosuite': v2Cryptosuite,
      'verificationMethod': verificationMethod,
      'proofPurpose': 'assertionMethod',
      'proofValue': c['g'],
    },
  };
}
