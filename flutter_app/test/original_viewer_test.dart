// Stage 4: the original-certificate viewer. Uses an injected loader, so no
// network or storage is involved; access rules themselves are enforced (and
// tested) on the server.

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:trusttrace_mobile/services/api_service.dart';
import 'package:trusttrace_mobile/widgets/original_viewer.dart';

// A valid 1×1 PNG.
final _png = Uint8List.fromList([
  0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
  0x89, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0xF8, 0xCF, 0xC0, 0xF0, 0x1F, 0x00, 0x05, 0x00, 0x01, 0xFF, 0x89, 0x99, 0x3D, 0x1D, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E,
  0x44, 0xAE, 0x42, 0x60, 0x82,
]);

Future<void> _pump(WidgetTester tester, OriginalFileResult result) async {
  await tester.pumpWidget(MaterialApp(
    home: OriginalViewerScreen(cred: const {'id': 'vc-1', 'achievementTitle': 'Hackathon Finalist'}, loader: () async => result),
  ));
  await tester.pumpAndSettle();
}

void main() {
  test('only credentials the server marked as viewable offer the original', () {
    expect(hasViewableOriginal({'original': {'available': true}}), isTrue);
    expect(hasViewableOriginal({'original': {'available': false}}), isFalse);
    expect(hasViewableOriginal({}), isFalse, reason: 'QR verification results carry no original');
  });

  testWidgets('the owner sees the image, zoom container and the sharing switch (off by default)', (tester) async {
    await _pump(tester, OriginalFileResult(bytes: _png, viewerRole: 'owner', original: const {'fileName': 'cert.png', 'mimeType': 'image/png', 'size': 70, 'sharedWithRecruiters': false}));
    expect(find.text('cert.png'), findsOneWidget);
    expect(find.byType(InteractiveViewer), findsOneWidget);
    expect(find.byType(Image), findsOneWidget);
    expect(find.text('Not shared with recruiters'), findsOneWidget);
    expect(tester.widget<SwitchListTile>(find.byType(SwitchListTile)).value, isFalse);
  });

  testWidgets('a recruiter or registrar gets no sharing control', (tester) async {
    await _pump(tester, OriginalFileResult(bytes: _png, viewerRole: 'recruiter', original: const {'fileName': 'cert.png', 'mimeType': 'image/png', 'size': 70}));
    expect(find.byType(SwitchListTile), findsNothing);
    expect(find.textContaining('Shared by the student'), findsOneWidget);
  });

  testWidgets('a refusal from the server is shown, not a file', (tester) async {
    await _pump(tester, const OriginalFileResult(error: 'The original certificate is not available.'));
    expect(find.text('The original certificate is not available.'), findsOneWidget);
    expect(find.byType(Image), findsNothing);
  });

  testWidgets('a PDF without a platform renderer explains where to view it', (tester) async {
    // No native PDF renderer (as on macOS): the channel answers null.
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(const MethodChannel('trusttrace/file_picker'), (call) async => null);
    addTearDown(() => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(const MethodChannel('trusttrace/file_picker'), null));
    await _pump(tester, OriginalFileResult(bytes: Uint8List.fromList('%PDF-1.4 test'.codeUnits), viewerRole: 'registrar', original: const {'fileName': 'award.pdf', 'mimeType': 'application/pdf', 'size': 13}));
    expect(find.textContaining('open TrustTrace on the web'), findsOneWidget);
  });
}
