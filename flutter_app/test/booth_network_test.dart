// Booth mode: the app learns the server's addresses from GET /api/network and,
// when its current address stops answering (the Mac switched Wi-Fi), moves to
// another address the server reported. Uses two real local HTTP servers.
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:trusttrace_mobile/services/api_service.dart';
import 'package:trusttrace_mobile/services/local_store.dart';

Future<HttpServer> fakeServer(Map<String, dynamic> Function() network) async {
  final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
  server.listen((req) {
    final path = req.uri.path;
    req.response.headers.contentType = ContentType.json;
    if (path == '/api/network') {
      req.response.write(jsonEncode(network()));
    } else if (path == '/api/auth/providers') {
      req.response.write(jsonEncode({'google': false, 'servedBy': server.port}));
    } else {
      req.response.statusCode = 404;
      req.response.write('{}');
    }
    req.response.close();
  });
  return server;
}

void main() {
  late Directory dir;
  setUp(() async {
    dir = await Directory.systemTemp.createTemp('tt-booth-');
    await LocalStore.initForTest(dir.path);
    ApiService.resetBoothStateForTest();
  });
  tearDown(() async {
    try {
      await dir.delete(recursive: true);
    } catch (_) {}
  });

  test('QR codes use the IP address the server reports, not the app\'s own address', () async {
    final a = await fakeServer(() => {'lan': true, 'preferred': 'http://192.168.0.29:3101', 'name': null, 'urls': ['http://192.168.0.29:3101']});
    await ApiService.setServerUrl('http://127.0.0.1:${a.port}');
    expect(ApiService.shareOrigin, 'http://127.0.0.1:${a.port}');
    await ApiService.refreshNetworkInfo();
    expect(ApiService.shareOrigin, 'http://192.168.0.29:3101');
    await a.close(force: true);
  });

  test('outside booth mode nothing changes', () async {
    final a = await fakeServer(() => {'lan': false});
    await ApiService.setServerUrl('http://127.0.0.1:${a.port}');
    await ApiService.refreshNetworkInfo();
    expect(ApiService.shareOrigin, 'http://127.0.0.1:${a.port}');
    expect(ApiService.knownServers, isEmpty);
    await a.close(force: true);
  });

  test('when the current address stops answering, the app switches to another reported address', () async {
    late HttpServer b;
    b = await fakeServer(() => {'lan': true, 'preferred': 'http://127.0.0.1:${b.port}', 'urls': ['http://127.0.0.1:${b.port}']});
    final a = await fakeServer(() => {'lan': true, 'preferred': 'http://127.0.0.1:${b.port}', 'name': 'http://127.0.0.1:${b.port}', 'urls': <String>[]});
    await ApiService.setServerUrl('http://127.0.0.1:${a.port}');
    await ApiService.refreshNetworkInfo();
    expect(ApiService.knownServers, contains('http://127.0.0.1:${b.port}/api'));

    await a.close(force: true); // the old network address is gone
    final providers = await ApiService.providers();
    expect(providers['servedBy'], b.port);
    expect(ApiService.apiBaseUrl, 'http://127.0.0.1:${b.port}/api');
    expect(ApiService.serverConnectedNotifier.value, isTrue);
    await b.close(force: true);
  });

  test('with no reachable address the app reports offline (and does not loop)', () async {
    final a = await fakeServer(() => {'lan': true, 'preferred': 'http://127.0.0.1:9', 'urls': ['http://127.0.0.1:9']});
    await ApiService.setServerUrl('http://127.0.0.1:${a.port}');
    await ApiService.refreshNetworkInfo();
    await a.close(force: true);
    await ApiService.providers();
    expect(ApiService.serverConnectedNotifier.value, isFalse);
  });
}
