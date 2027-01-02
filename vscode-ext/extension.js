/* MDhist pre VS Code: vlastný editor (webview) nad .md súborom.
   Text žije v TextDocumente VS Code (ukladanie, autosave, ⌘S),
   história sa ukladá vedľa do <meno>.mdhist pri každom uložení súboru. */
'use strict';

const vscode = require('vscode');
const path = require('path');

const VIEW_TYPE = 'mdhist.editor';
const norm = (s) => s.replace(/\r\n?/g, '\n');

function histUriFor(uri) {
  if (uri.scheme === 'untitled') return null;
  return uri.with({ path: uri.path.replace(/\.(md|markdown)$/i, '') + '.mdhist' });
}

// pozícia (riadok, stĺpec) v texte s \n – rovnaká v dokumente s CRLF
function posAt(text, offset) {
  let line = 0, last = -1;
  for (let i = text.indexOf('\n'); i !== -1 && i < offset; i = text.indexOf('\n', i + 1)) { line++; last = i; }
  return new vscode.Position(line, offset - last - 1);
}

function nonce() {
  const c = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < 32; i++) s += c[Math.floor(Math.random() * c.length)];
  return s;
}

class MdhistEditorProvider {
  constructor(context) { this.context = context; this.activeUri = null; }

  resolveCustomTextEditor(document, panel) {
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    panel.webview.options = { enableScripts: true, localResourceRoots: [media] };
    panel.webview.html = this.html(panel.webview, media);

    const histUri = histUriFor(document.uri);
    const baseName = path.basename(document.uri.path).replace(/\.(md|markdown)$/i, '');
    let webText = norm(document.getText());   // text, ktorý má webview
    let applying = 0, needCheck = false, queue = Promise.resolve();
    const post = (m) => panel.webview.postMessage(m);

    const checkExternal = () => {
      needCheck = false;
      const t = norm(document.getText());
      if (t !== webText) { webText = t; post({ type: 'external', text: t }); }
    };

    // zmena z webview -> minimálna úprava TextDocumentu
    const applyFromWebview = (text) => {
      if (text === webText) return;
      const old = webText;
      let p = 0;
      const n = Math.min(old.length, text.length);
      while (p < n && old.charCodeAt(p) === text.charCodeAt(p)) p++;
      let e1 = old.length, e2 = text.length;
      while (e1 > p && e2 > p && old.charCodeAt(e1 - 1) === text.charCodeAt(e2 - 1)) { e1--; e2--; }
      const range = new vscode.Range(posAt(old, p), posAt(old, e1));
      const ins = text.slice(p, e2);
      webText = text;
      applying++;
      queue = queue.then(async () => {
        const we = new vscode.WorkspaceEdit();
        we.replace(document.uri, range, ins);
        try { await vscode.workspace.applyEdit(we); } catch (e) { console.error('MDhist edit failed', e); }
      }).finally(() => {
        applying--;
        if (applying === 0 && needCheck) checkExternal();
      });
    };

    const readHist = async () => {
      if (!histUri) return null;
      try { return Buffer.from(await vscode.workspace.fs.readFile(histUri)).toString('utf8'); }
      catch (e) { return null; }
    };

    let histBroken = false;
    const writeHist = async (data) => {
      if (!histUri) return;
      try {
        if (histBroken) {   // poškodenú históriu pred prepísaním zálohovať
          const bak = histUri.with({ path: histUri.path + '.bak' });
          try { await vscode.workspace.fs.copy(histUri, bak, { overwrite: true }); } catch (e) { /* nebola */ }
          histBroken = false;
        }
        await vscode.workspace.fs.writeFile(histUri, Buffer.from(data, 'utf8'));
        post({ type: 'saved', t: Date.now() });
      } catch (e) {
        vscode.window.showErrorMessage('MDhist: could not save history to ' + path.basename(histUri.path) + ': ' + e.message);
      }
    };

    const subs = [];
    subs.push(panel.webview.onDidReceiveMessage(async (m) => {
      if (m.type === 'ready') {
        webText = norm(document.getText());
        post({
          type: 'init', text: webText, hist: await readHist(), name: baseName,
          histFile: histUri ? path.basename(histUri.path) : null,
        });
      } else if (m.type === 'edit') {
        applyFromWebview(m.text);
      } else if (m.type === 'history') {
        if (m.save) await writeHist(m.data);
      } else if (m.type === 'histBroken') {
        histBroken = true;
      }
    }));

    subs.push(vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.document !== document || !e.contentChanges.length) return;
      if (applying) { needCheck = true; return; }
      checkExternal();
    }));

    // pri uložení .md uložiť aj históriu (webview najprv dokončí rozpísanú revíziu)
    subs.push(vscode.workspace.onDidSaveTextDocument((d) => {
      if (d === document) post({ type: 'flush', save: true });
    }));

    const track = () => { if (panel.active) this.activeUri = document.uri; };
    track();
    subs.push(panel.onDidChangeViewState(track));
    panel.onDidDispose(() => subs.forEach((s) => s.dispose()));
  }

  html(webview, media) {
    const u = (f) => webview.asWebviewUri(vscode.Uri.joinPath(media, f)).toString();
    const n = nonce();
    const scripts = ['diff.js', 'highlight.js', 'history.js', 'track.js', 'editor.js', 'app.js']
      .map((f) => '<script nonce="' + n + '" src="' + u(f) + '"></script>').join('\n');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; img-src ${webview.cspSource} data:; script-src 'nonce-${n}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${u('style.css')}">
<title>MDhist</title>
</head>
<body>
${BODY}
${scripts}
</body>
</html>`;
  }
}

const BODY = `<header class="toolbar">
  <div class="brand" title="MDhist – Markdown editor with history">MD<span>hist</span></div>
  <div class="group">
    <span class="mode-label">Mode:</span>
    <div class="seg" id="segRw" role="radiogroup" aria-label="Editor mode" title="View: read and copy only · R/W: editing (or double-click the text)">
      <button type="button" role="radio" data-rw="view" aria-checked="false" title="View: no caret, text can be selected and copied">View</button>
      <button type="button" role="radio" data-rw="rw" aria-checked="true" title="R/W: edit the text">R/W</button>
    </div>
  </div>
  <div class="group">
    <span class="mode-label">Display:</span>
    <div class="seg" id="segDiff" role="radiogroup" aria-label="Display mode" title="Toggle display (Ctrl/⌘+Shift+M)">
      <button type="button" role="radio" data-mode="final" aria-checked="true" title="Clean: current text without change marks">Clean</button>
      <button type="button" role="radio" data-mode="suggestion" aria-checked="false" title="Base diff: additions coloured, deletions struck through, against the chosen base version">Base diff</button>
    </div>
    <span id="vsInfo" class="vs" hidden></span>
    <span id="diffStats" class="diff-stats"></span>
  </div>
  <div class="group">
    <button id="btnHist" type="button" class="toggle" aria-pressed="true" title="Show / hide the history bar (Ctrl/⌘+Shift+H)">History bar</button>
  </div>
</header>

<main class="layout" id="layout">
  <section class="editor-col pane-active">
    <div id="banner" class="banner" hidden></div>
    <div class="editor-wrap">
      <div id="ed" class="ed" aria-label="Document text"></div>
    </div>
  </section>

  <aside class="history">
    <div class="history-head">
      <h2>History <span id="histCount" class="hist-count"></span></h2>
    </div>
    <div class="cp-box">
      <span class="cp-title">Base</span>
      <span id="cpInfo" class="cp-info"></span>
    </div>
    <div class="hist-buttons">
      <button id="btnSetCp" type="button" class="small" title="Use the selected version as base (Space or double-click)">Set as base</button>
      <button id="btnRestore" type="button" class="small" title="Return the text to the selected version (history is kept)">Restore this version</button>
      <button id="btnLabel" type="button" class="small" title="Name / comment the selected version (Enter)">★ Rename</button>
    </div>
    <ol id="histList" class="hist-list" tabindex="0" aria-label="History browser"></ol>
    <div class="hist-help">Esc editor ⇄ history · ⌘⇧H hide · click/↑↓ show · Enter rename · Space/double-click base</div>
  </aside>
</main>

<footer class="status">
  <span id="stCaret" class="caret"></span>
  <span id="stText"></span>
  <span id="stHist"></span>
  <span id="stSave"></span>
</footer>`;

function activate(context) {
  const provider = new MdhistEditorProvider(context);
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(VIEW_TYPE, provider, {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: false,
    }),
    vscode.commands.registerCommand('mdhist.open', (uri) => {
      uri = uri instanceof vscode.Uri ? uri : vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.uri;
      if (uri) vscode.commands.executeCommand('vscode.openWith', uri, VIEW_TYPE);
    }),
    vscode.commands.registerCommand('mdhist.openAsText', (uri) => {
      uri = uri instanceof vscode.Uri ? uri : provider.activeUri;
      if (uri) vscode.commands.executeCommand('vscode.openWith', uri, 'default');
    }),
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
