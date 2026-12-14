// Stage 18 — the hidden Developer Mode gesture in the mobile app: seven quick
// taps on the version label reveal the developer key field; fewer do nothing.
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:trusttrace_mobile/screens/auth_screen.dart';
import 'package:trusttrace_mobile/theme/trusttrace_theme.dart';

void main() {
  Future<void> pumpAuth(WidgetTester tester) async {
    tester.view.physicalSize = const Size(390 * 3, 844 * 3);
    tester.view.devicePixelRatio = 3;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(MaterialApp(
      theme: TrustTraceTheme.lightTheme,
      // A server that needs the developer key (demo logins off).
      home: AuthScreen(onAuthenticated: (_, __) {}, providersForTest: const {'google': {'enabled': false}, 'demoLogin': false, 'developerKeyRequired': true}),
    ));
    await tester.pump();
  }

  Future<void> tapVersion(WidgetTester tester, int times) async {
    final label = find.text('TrustTrace v$kAppVersion');
    await tester.ensureVisible(label);
    for (var i = 0; i < times; i++) {
      await tester.tap(label, warnIfMissed: false);
      await tester.pump(const Duration(milliseconds: 100));
    }
    await tester.pumpAndSettle();
  }

  testWidgets('six taps on the version label do nothing; seven reveal the developer key field', (tester) async {
    await pumpAuth(tester);
    expect(find.widgetWithText(TextField, 'Developer key'), findsNothing);
    await tapVersion(tester, 6);
    expect(find.widgetWithText(TextField, 'Developer key'), findsNothing, reason: 'six taps: still hidden');
    // (The app times taps with the wall clock; the 1.5 s reset is covered by the web E2E.)
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 1700)));
    await tapVersion(tester, 7);
    expect(find.widgetWithText(TextField, 'Developer key'), findsOneWidget, reason: 'seven taps: developer key field');
    // No demo account is shown before the key is verified.
    expect(find.textContaining('stage9c-demo.test'), findsNothing);
  });
}
