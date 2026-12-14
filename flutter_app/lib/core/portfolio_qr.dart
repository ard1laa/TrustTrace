// The two TrustTrace QR codes — same formats as src/lib/portfolioQr.js.
//
// "Quick scan": <origin>/v/<code> — a short link any phone camera opens in the
// browser; the page fetches the shared credentials and checks them live.
// "Offline QR": <origin>/verify#tt2=<base64url(JSON)> — the signed Credential
// v2 data itself (no name, student ID, email or file), checked on the scanning
// device; live status is added when it is online. The fragment is never sent
// to a server.
import 'dart:convert';
import 'dart:typed_data';

import 'credential_v2.dart';

/// Keeps the code readable by a phone camera from a screen (same as the website).
const offlineQrMaxUrl = 1600;

String _b64url(List<int> bytes) => base64Url.encode(bytes).replaceAll('=', '');
Uint8List _b64urlDecode(String s) => base64Url.decode(base64Url.normalize(s));

/// Quick scan link.
String shareLink(String origin, String code) => '$origin/v/$code';

String? extractShareCode(String text) {
  final m = RegExp(r'(?:/v/|^trusttrace:v:)([0-9a-zA-Z]{8})(?:[/?#]|$)').firstMatch(text.trim());
  return m?.group(1)?.toLowerCase();
}

/// Credentials that can go into an Offline QR: issued, shared, Credential v2.
List<Map<String, dynamic>> offlineEligible(List<Map<String, dynamic>> credentials) => credentials
    .where((c) => c['isPublic'] != false && c['state'] == 'Locked' && c['supersededBy'] == null && isCredentialV2(c['verifiableCredential']))
    .toList()
  ..sort((a, b) => '${b['issuanceDate']}'.compareTo('${a['issuanceDate']}'));

class OfflineQr {
  final String url;
  final int count;
  final int total;
  const OfflineQr(this.url, this.count, this.total);
}

String _offlineUrl(List<Map<String, dynamic>> compact, String origin) =>
    '$origin/verify#tt2=${_b64url(utf8.encode(jsonEncode({'v': 2, 'x': DateTime.now().toUtc().toIso8601String(), 'c': compact})))}';

/// The Offline QR link for the given credentials (most recent first), keeping
/// as many as fit a phone-scannable code.
OfflineQr buildOfflineQr(List<Map<String, dynamic>> credentials, String origin) {
  final eligible = offlineEligible(credentials);
  final chosen = <Map<String, dynamic>>[];
  var url = '';
  for (final cred in eligible) {
    final next = [...chosen, compactCredentialV2(cred['verifiableCredential'] as Map)];
    final candidate = _offlineUrl(next, origin);
    if (chosen.isNotEmpty && candidate.length > offlineQrMaxUrl) break;
    chosen
      ..clear()
      ..addAll(next);
    url = candidate;
  }
  return OfflineQr(url, chosen.length, eligible.length);
}

/// The Offline QR payload in a scanned text, or null.
Map<String, dynamic>? decodeOfflineQr(String text) {
  final match = RegExp(r'[#&]tt2=([A-Za-z0-9_-]+)').firstMatch(text);
  if (match == null) return null;
  try {
    final payload = jsonDecode(utf8.decode(_b64urlDecode(match.group(1)!)));
    if (payload is Map && payload['v'] == 2 && payload['c'] is List && (payload['c'] as List).isNotEmpty && (payload['c'] as List).length <= 10) {
      return Map<String, dynamic>.from(payload);
    }
  } catch (_) {}
  return null;
}

/// The retired first-generation offline QR (#tt1=, carried personal details).
bool isRetiredOfflineQr(String text) => RegExp(r'[#&?]tt1=').hasMatch(text);

/// Base64url proof value → (r, s) hex, or null.
(String, String)? signatureHex(String proofValue) {
  try {
    final bytes = _b64urlDecode(proofValue);
    if (bytes.length != 64) return null;
    String hex(List<int> b) => b.map((x) => x.toRadixString(16).padLeft(2, '0')).join();
    return (hex(bytes.sublist(0, 32)), hex(bytes.sublist(32)));
  } catch (_) {
    return null;
  }
}
