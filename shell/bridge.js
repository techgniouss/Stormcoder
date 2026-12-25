// Runs first inside the chat and settings frames. Gives the chat UI the same messaging
// object an editor webview gets, carried over postMessage to the shell, which relays it to
// the host process. The UI's own scripts are untouched.
(function () {
	// Apply the shell's theme before first paint so the frame never flashes the wrong one.
	try { document.documentElement.dataset.theme = new URLSearchParams(location.search).get('theme') || 'dark'; } catch (e) { /* default theme */ }
	const view = location.pathname.split('/').filter(Boolean).pop() || 'chat';
	const stateKey = 'stormcoder-state-' + view;
	window.acquireVsCodeApi = function () {
		return {
			postMessage: function (message) { parent.postMessage({ mj: 'toHost', view: view, message: message }, location.origin); },
			getState: function () {
				try { return JSON.parse(localStorage.getItem(stateKey) || 'null'); } catch (e) { return null; }
			},
			setState: function (state) {
				try { localStorage.setItem(stateKey, JSON.stringify(state)); } catch (e) { /* storage unavailable */ }
			},
		};
	};
	window.addEventListener('message', function (e) {
		const d = e.data;
		// The chat can embed pages a model wrote (visual replies). Such a frame, or any other
		// window, must not be able to pass itself off as the host: anything that was really
		// posted from somewhere other than the shell is dropped here, before the UI's own
		// listener sees it. Host messages are re-dispatched below and carry no source.
		if (e.source && e.source !== parent) { e.stopImmediatePropagation(); return; }
		if (e.source !== parent || !d || typeof d.mj !== 'string') { return; }
		// Swallow the envelope so the UI's own listeners only ever see host messages.
		e.stopImmediatePropagation();
		if (d.mj === 'toView') {
			window.dispatchEvent(new MessageEvent('message', { data: d.message }));
		} else if (d.mj === 'nav') {
			window.dispatchEvent(new CustomEvent('stormcoder-nav', { detail: d }));
		}
	}, true);
	window.addEventListener('keydown', function (e) {
		var t = e.target;
		var typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
		if (e.key === '?' && !typing && !e.ctrlKey && !e.metaKey) {
			parent.postMessage({ mj: 'key', key: '?' }, location.origin);
			e.preventDefault();
			return;
		}
		// Palette and navigation shortcuts work wherever focus is.
		if (e.ctrlKey && e.key === 'Tab') {
			parent.postMessage({ mj: 'key', key: e.shiftKey ? 'shift+tab' : 'tab' }, location.origin);
			e.preventDefault();
			return;
		}
		if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && /^[1-5,kwn]$/i.test(e.key)) {
			parent.postMessage({ mj: 'key', key: e.key.toLowerCase() }, location.origin);
			e.preventDefault();
		}
	});
	// A folder dropped on the chat opens as a project. The shell does that, so it gets the folder;
	// the UI's own drop handling, which is for files, never sees it.
	window.addEventListener('drop', function (e) {
		var items = e.dataTransfer ? Array.prototype.slice.call(e.dataTransfer.items) : [];
		var folder = items.filter(function (item) { var entry = item.webkitGetAsEntry && item.webkitGetAsEntry(); return entry && entry.isDirectory; })[0];
		var file = folder && folder.getAsFile();
		if (!file) { return; }
		e.preventDefault();
		e.stopImmediatePropagation();
		parent.postMessage({ mj: 'folderDrop', file: file }, location.origin);
		// Takes the drop highlight away again.
		window.dispatchEvent(new Event('blur'));
	}, true);
}());
