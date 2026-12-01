// Runs in every Drive frame: relays captured stream lists to the service worker,
// and can start the (muted) player when the extension needs it to load.
window.addEventListener('message', (event) => {
  if (event.source !== window || event.data?.source !== 'gdvd-hook') return;
  chrome.runtime
    .sendMessage({ type: 'captured', url: event.data.url, body: event.data.body })
    .catch(() => {});
});

chrome.runtime.onMessage.addListener((message) => {
  if (message.type !== 'play') return;
  const video = document.querySelector('video');
  if (video) {
    const { muted, paused } = video;
    video.muted = true;
    video.play().catch(() => {});
    // Put the player back the way the user had it.
    setTimeout(() => {
      if (paused) video.pause();
      video.muted = muted;
    }, 9000);
  } else {
    document.querySelector('.ytp-large-play-button')?.click();
  }
});
