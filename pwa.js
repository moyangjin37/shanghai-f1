(() => {
  'use strict';

  const APK_HOST = 'appassets.androidplatform.net';

  // The Android APK serves its assets through WebViewAssetLoader; offline
  // playback there is handled by the APK itself, so do not install a service
  // worker on that internal origin. On a normal HTTPS/localhost web origin,
  // cache the whole game for offline PWA use.
  if ('serviceWorker' in navigator && window.isSecureContext && location.hostname !== APK_HOST) {
    const register = () => {
      navigator.serviceWorker.register('./service-worker.js', { scope: './' })
        .catch((err) => console.warn('[PWA] 离线缓存注册失败', err));
    };
    if (document.readyState === 'complete') register();
    else window.addEventListener('load', register, { once: true });
  }

  // Show iOS Safari users how to install the page as a home-screen web app.
  // Android/desktop users do not need this notice.
  const tip = document.getElementById('ios-install');
  if (!tip) return;
  const ua = navigator.userAgent || '';
  const isIOS = /iPhone|iPad|iPod/.test(ua)
    || (/Macintosh/.test(ua) && (navigator.maxTouchPoints || 0) > 1);
  const standalone = navigator.standalone === true
    || (typeof window.matchMedia === 'function'
      && window.matchMedia('(display-mode: standalone)').matches);
  let dismissed = false;
  try {
    dismissed = localStorage.getItem('f1IosInstallDismissed') === '1';
  } catch (err) {}

  if (!isIOS || standalone || dismissed) return;

  tip.classList.add('show');
  const close = document.getElementById('ios-install-close');
  if (close) {
    close.addEventListener('click', () => {
      tip.classList.remove('show');
      try {
        localStorage.setItem('f1IosInstallDismissed', '1');
      } catch (err) {}
    });
  }
})();
