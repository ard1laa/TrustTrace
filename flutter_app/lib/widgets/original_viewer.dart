import 'dart:typed_data';

import 'package:flutter/material.dart';

import '../services/api_service.dart';
import '../theme/trusttrace_theme.dart';
import 'common.dart';

/// Whether a credential (as the server sent it) has an original file this user may open.
bool hasViewableOriginal(Map<String, dynamic> cred) => cred['original'] is Map && (cred['original'] as Map)['available'] == true;

/// Opens the original uploaded certificate (Stage 4). The server decides who
/// may see it; the file is held in memory only and dropped when this closes.
Future<void> showOriginalViewer(BuildContext context, Map<String, dynamic> cred) => Navigator.of(context).push(
      MaterialPageRoute(fullscreenDialog: true, builder: (_) => OriginalViewerScreen(cred: cred)),
    );

class OriginalViewerScreen extends StatefulWidget {
  final Map<String, dynamic> cred;

  /// For tests: load from here instead of the network.
  final Future<OriginalFileResult> Function()? loader;
  const OriginalViewerScreen({super.key, required this.cred, this.loader});

  @override
  State<OriginalViewerScreen> createState() => _OriginalViewerScreenState();
}

class _OriginalViewerScreenState extends State<OriginalViewerScreen> {
  OriginalFileResult? _file;
  List<Uint8List>? _pages;
  bool _loading = true;
  bool _pdfUnsupported = false;
  bool? _shared;
  bool _saving = false;
  int _page = 0;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final file = await (widget.loader?.call() ?? ApiService.fetchOriginal('${widget.cred['id']}'));
    List<Uint8List>? pages;
    var unsupported = false;
    if (file.ok && file.original['mimeType'] == 'application/pdf') {
      pages = await ApiService.renderPdfPages(file.bytes!);
      unsupported = pages == null || pages.isEmpty;
    }
    if (!mounted) return;
    setState(() {
      _file = file;
      _pages = pages;
      _pdfUnsupported = unsupported;
      _shared = file.original['sharedWithRecruiters'] is bool ? file.original['sharedWithRecruiters'] as bool : null;
      _loading = false;
    });
  }

  Future<void> _toggleSharing(bool value) async {
    setState(() => _saving = true);
    final res = await ApiService.setOriginalSharing('${widget.cred['id']}', value);
    if (!mounted) return;
    setState(() {
      _saving = false;
      if (res.ok) _shared = value;
    });
    showToast(context, res.ok ? '${res.data['message'] ?? 'Saved.'}' : res.error ?? 'Could not change sharing.', error: !res.ok);
  }

  String _size(num bytes) => bytes >= 1024 * 1024 ? '${(bytes / 1024 / 1024).toStringAsFixed(1)} MB' : '${(bytes / 1024).ceil()} KB';

  @override
  Widget build(BuildContext context) {
    final hint = Theme.of(context).hintColor;
    final file = _file;
    return Scaffold(
      appBar: AppBar(
        title: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          const Text('Original certificate', style: TextStyle(fontSize: 16, fontWeight: FontWeight.w700)),
          Text('${widget.cred['achievementTitle'] ?? ''}', maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 12, color: hint)),
        ]),
      ),
      body: SafeArea(
        child: _loading
            ? const Center(child: CircularProgressIndicator())
            : !file!.ok
                ? Center(child: Padding(padding: const EdgeInsets.all(24), child: Text(file.error ?? 'Could not open the original.', textAlign: TextAlign.center)))
                : Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                    Padding(
                      padding: const EdgeInsets.fromLTRB(16, 12, 16, 8),
                      child: Row(children: [
                        const Icon(Icons.description_outlined, size: 18, color: TrustTraceTheme.linkedInBlue),
                        const SizedBox(width: 8),
                        Expanded(child: Text('${file.original['fileName'] ?? 'certificate'}', maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 13))),
                        Text(_size((file.original['size'] as num?) ?? file.bytes!.length), style: TextStyle(fontSize: 12, color: hint)),
                        if (_pages != null && _pages!.length > 1) ...[
                          const SizedBox(width: 10),
                          Text('Page ${_page + 1} of ${_pages!.length}', style: TextStyle(fontSize: 12, color: hint)),
                        ],
                      ]),
                    ),
                    Expanded(child: _viewer(file)),
                    _footer(context, file),
                  ]),
      ),
    );
  }

  Widget _viewer(OriginalFileResult file) {
    final frame = BoxDecoration(color: Theme.of(context).brightness == Brightness.dark ? TrustTraceTheme.darkBg : TrustTraceTheme.lightBg);
    if (file.original['mimeType'] == 'application/pdf') {
      if (_pdfUnsupported) {
        return Container(
          decoration: frame,
          padding: const EdgeInsets.all(24),
          alignment: Alignment.center,
          child: const Text(
            'This original is a PDF. PDF preview isn’t available in this version of the app — open TrustTrace on the web to view it. Your access rules are the same there.',
            textAlign: TextAlign.center,
          ),
        );
      }
      return Container(
        decoration: frame,
        child: PageView.builder(
          itemCount: _pages!.length,
          onPageChanged: (i) => setState(() => _page = i),
          itemBuilder: (_, i) => InteractiveViewer(minScale: 1, maxScale: 6, child: Center(child: Image.memory(_pages![i], gaplessPlayback: true))),
        ),
      );
    }
    return Container(
      decoration: frame,
      child: InteractiveViewer(
        minScale: 0.5,
        maxScale: 6,
        child: Center(child: Image.memory(file.bytes!, gaplessPlayback: true, errorBuilder: (_, __, ___) => const Text('This image could not be displayed.'))),
      ),
    );
  }

  Widget _footer(BuildContext context, OriginalFileResult file) {
    final hint = Theme.of(context).hintColor;
    if (file.viewerRole == 'owner') {
      final shared = _shared == true;
      return SwitchListTile(
        value: shared,
        onChanged: _saving ? null : _toggleSharing,
        secondary: Icon(shared ? Icons.group_outlined : Icons.lock_outline, color: shared ? TrustTraceTheme.successGreen : hint),
        title: Text(shared ? 'Shared with recruiters' : 'Not shared with recruiters', style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 13.5)),
        subtitle: Text(
          shared
              ? 'Approved recruiters who can see this certificate may view this file. Turn it off at any time.'
              : 'Only you and the registrars reviewing it can see this file. QR verification works without sharing it.',
          style: const TextStyle(fontSize: 12),
        ),
      );
    }
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 10, 16, 12),
      child: Text(
        file.viewerRole == 'recruiter'
            ? 'Shared by the student. Your access is recorded and ends if they stop sharing.'
            : 'Shown for review. Access to originals is recorded in the audit log.',
        style: TextStyle(fontSize: 12, color: hint),
      ),
    );
  }
}
