async function dailySdk(src) {
  if (!window.Daily) await new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.onload = resolve;
    script.onerror = reject;
    document.head.append(script);
  });
  return window.Daily;
}

export async function mount(container, access, { dailySrc = '/daily.js', onLeave = () => {} } = {}) {
  const { provider, url, token, closesAt } = access;
  const sdk = provider === 'daily' && await dailySdk(dailySrc);
  if (closesAt <= Date.now() || !container.isConnected) throw Error('Classroom closed');
  let call;
  let closed = false;
  const leave = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    container.replaceChildren();
    call?.destroy().catch(() => {});
    onLeave();
  };
  const timer = setTimeout(leave, closesAt - Date.now());
  try {
    if (provider === 'daily') {
      call = sdk.createFrame(container, { showLeaveButton: true });
      call.on('left-meeting', leave);
      call.iframe().title = 'Video classroom';
      await call.join({ url, token });
    } else if (provider === 'jitsi') {
      const frame = document.createElement('iframe');
      frame.title = 'Video classroom';
      frame.allow = 'camera; microphone; display-capture; fullscreen; autoplay';
      frame.referrerPolicy = 'no-referrer';
      // Jitsi parses hash parameters as JSON. The fragment stays out of the HTTP request.
      frame.src = `${url}#jwt=${encodeURIComponent(JSON.stringify(token))}&config.startWithAudioMuted=true&config.startWithVideoMuted=true`;
      container.append(frame);
    } else throw Error('Unknown video provider');
    return leave;
  } catch (error) {
    leave();
    throw error;
  }
}
