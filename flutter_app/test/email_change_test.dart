// Stage 1 follow-up: email changes go through the confirmation-link endpoint
// (re-authenticated), never straight through the profile update.
import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:trusttrace_mobile/screens/profile_settings_screen.dart';
import 'package:trusttrace_mobile/theme/trusttrace_theme.dart';

http.Response json(int status, Object body) => http.Response(jsonEncode(body), status, headers: {'content-type': 'application/json'});

const user = {
  'id': 'u1',
  'name': 'Sam Lee',
  'email': 'sam@student.utm.my',
  'role': 'student',
  'hasPassword': true,
  'linkedProviders': <String>[],
};

Future<void> pumpProfile(WidgetTester tester, Map<String, dynamic> u) async {
  tester.view.physicalSize = const Size(430 * 3, 2400 * 3);
  tester.view.devicePixelRatio = 3;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(MaterialApp(
    theme: TrustTraceTheme.lightTheme,
    home: Scaffold(body: ProfileSettingsScreen(user: u, onUserChanged: () {}, onLogout: () {})),
  ));
  await tester.pump();
}

void main() {
  testWidgets('a pending change is shown, with a way to cancel it', (tester) async {
    final client = MockClient((req) async => json(200, {'google': {'enabled': false}}));
    await http.runWithClient(() async {
      await pumpProfile(tester, {...user, 'pendingEmail': 'sam.new@student.utm.my'});
      expect(find.textContaining('Waiting for confirmation of sam.new@student.utm.my'), findsOneWidget);
      expect(find.text('Cancel email change'), findsOneWidget);
    }, () => client);
  });

  testWidgets('Update email asks the server for a confirmation link, with the current password', (tester) async {
    final calls = <http.Request>[];
    final client = MockClient((req) async {
      calls.add(req);
      if (req.url.path.endsWith('/auth/providers')) return json(200, {'google': {'enabled': false}});
      if (req.url.path.endsWith('/auth/email-change')) {
        return json(202, {'ok': true, 'pendingEmail': 'sam.new@student.utm.my', 'message': 'If sam.new@student.utm.my can be used, we\'ve sent it a confirmation link.'});
      }
      return json(404, {});
    });
    await http.runWithClient(() async {
      await pumpProfile(tester, user);
      await tester.enterText(find.widgetWithText(TextField, 'Email'), 'sam.new@student.utm.my');
      await tester.enterText(find.widgetWithText(TextField, 'Current password'), 'password123');
      await tester.pump();
      await tester.tap(find.widgetWithText(OutlinedButton, 'Update email'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));
      final change = calls.where((r) => r.url.path.endsWith('/auth/email-change')).toList();
      expect(change, hasLength(1));
      expect(change.single.method, 'POST');
      expect(jsonDecode(change.single.body), {'email': 'sam.new@student.utm.my', 'currentPassword': 'password123'});
      expect(calls.where((r) => r.url.path.contains('/auth/profile/')), isEmpty, reason: 'never through the profile update');
      await tester.pump(const Duration(seconds: 5)); // let the toast time out
    }, () => client);
  });

  testWidgets('Unlink Google sends the current password (and asks for it first)', (tester) async {
    final calls = <http.Request>[];
    final client = MockClient((req) async {
      calls.add(req);
      if (req.url.path.endsWith('/auth/providers')) return json(200, {'google': {'enabled': true, 'webClientId': 'x', 'iosClientId': 'y'}});
      if (req.method == 'DELETE' && req.url.path.endsWith('/auth/link/google')) return json(200, {'ok': true, 'message': 'Google unlinked.'});
      return json(404, {});
    });
    await http.runWithClient(() async {
      await pumpProfile(tester, {...user, 'linkedProviders': ['google']});
      final chipDelete = find.byTooltip('Unlink');
      await tester.tap(chipDelete);
      await tester.pump();
      expect(calls.where((r) => r.method == 'DELETE'), isEmpty, reason: 'nothing is sent without the password');
      await tester.pump(const Duration(seconds: 5));
      await tester.enterText(find.widgetWithText(TextField, 'Current password'), 'password123');
      await tester.tap(chipDelete);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));
      final del = calls.where((r) => r.method == 'DELETE').toList();
      expect(del, hasLength(1));
      expect(jsonDecode(del.single.body), {'currentPassword': 'password123'});
      await tester.pump(const Duration(seconds: 5));
    }, () => client);
  });
}
