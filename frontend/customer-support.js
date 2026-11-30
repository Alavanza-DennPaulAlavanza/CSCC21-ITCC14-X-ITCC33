// Lazy-load the official Tawk.to widget; ACS does not explicitly pass account data or tokens.
(function () {
    'use strict';
    let loaded = false;
    let stopped = false;
    const launcher = () => document.getElementById('chat-toggle-btn');
    window.acsStopSupport = function () {
        stopped = true;
        if (launcher()) launcher().hidden = true;
        // A third-party widget failure must never prevent ACS logout.
        try { window.Tawk_API?.hideWidget?.(); } catch (_) {}
    };
    window.toggleCustomerChat = function (show) {
        if (!show || stopped) return;
        if (!customerReady || customerStopped || customerLoggingOut) {
            customerToast('Please wait until your account has loaded.', 'blue'); return;
        }
        const url = window.ACS_TAWK_EMBED_URL;
        if (!url || !/^https:\/\/embed\.tawk\.to\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+$/.test(url)) {
            customerToast('Support chat is not configured yet.', 'blue'); return;
        }
        if (loaded) { window.Tawk_API?.maximize?.(); return; }
        if (document.getElementById('acs-tawk-embed')) return;
        customerToast('Opening support chat…', 'blue');
        window.Tawk_API = window.Tawk_API || {};
        window.Tawk_LoadStart = new Date();
        window.Tawk_API.onLoad = function () {
            loaded = true;
            if (stopped || customerStopped || customerLoggingOut) {
                window.Tawk_API.hideWidget?.(); return;
            }
            // Let the native widget supply its own minimize/reopen launcher.
            if (launcher()) launcher().hidden = true;
            window.Tawk_API.showWidget?.();
            window.Tawk_API.maximize?.();
        };
        const script = document.createElement('script');
        script.id = 'acs-tawk-embed';
        script.async = true;
        script.src = url;
        script.charset = 'UTF-8';
        script.crossOrigin = 'anonymous';
        script.onerror = function () {
            script.remove(); loaded = false;
            if (!stopped) customerToast('Support chat could not be loaded. Please try again.', 'red');
        };
        document.head.append(script);
    };
})();
