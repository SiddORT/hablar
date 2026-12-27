import { useEffect, useRef, useState } from 'react';

export type VideoSample = { playing: boolean; time: number; duration: number };

type Props = {
  provider: 'youtube' | 'vimeo';
  videoId: string;
  title: string;
  startAt?: number;
  /** Called about twice a second, and at once when playback stops. */
  onSample: (sample: VideoSample) => void;
};

// Only these two player scripts are ever loaded.
const SCRIPTS = { youtube: 'https://www.youtube.com/iframe_api', vimeo: 'https://player.vimeo.com/api/player.js' };
const loading: Partial<Record<keyof typeof SCRIPTS, Promise<void>>> = {};

function loadApi(provider: keyof typeof SCRIPTS) {
  return loading[provider] ??= new Promise<void>((resolve, reject) => {
    const host = window as any;
    if (provider === 'youtube' ? host.YT?.Player : host.Vimeo?.Player) { resolve(); return; }
    const script = document.createElement('script');
    script.src = SCRIPTS[provider];
    const fail = () => { delete loading[provider]; script.remove(); reject(new Error('player unavailable')); };
    const timer = window.setTimeout(fail, 20_000);
    const ready = () => { window.clearTimeout(timer); resolve(); };
    if (provider === 'youtube') host.onYouTubeIframeAPIReady = ready;
    else script.onload = ready;
    script.onerror = () => { window.clearTimeout(timer); fail(); };
    document.head.appendChild(script);
  });
}

// Resuming at the very end would leave nothing to play.
const nearEnd = (time: number, duration: number) => duration > 0 && time > duration - 3;

export function VideoPlayer({ provider, videoId, title, startAt = 0, onSample }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const report = useRef(onSample);
  report.current = onSample;
  const start = useRef(startAt);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let disposed = false;
    let timer: number | undefined;
    let destroy = () => {};
    const state: VideoSample = { playing: false, time: start.current, duration: 0 };
    const send = () => { if (!disposed) report.current({ ...state }); };
    setFailed(false);
    loadApi(provider).then(() => {
      if (disposed || !box.current) return;
      const host = window as any;
      const target = document.createElement(provider === 'youtube' ? 'div' : 'iframe');
      box.current.replaceChildren(target);
      if (provider === 'youtube') {
        let ready = false;
        const player = new host.YT.Player(target, {
          host: 'https://www.youtube-nocookie.com',
          videoId,
          title,
          playerVars: { rel: 0, playsinline: 1, start: Math.floor(start.current), origin: window.location.origin },
          events: {
            onReady: () => {
              ready = true;
              state.duration = player.getDuration() || 0;
              if (nearEnd(start.current, state.duration)) { state.time = 0; player.seekTo(0, true); }
              send();
            },
            onStateChange: (event: { data: number }) => {
              state.playing = event.data === 1;
              state.time = player.getCurrentTime();
              state.duration = player.getDuration() || state.duration;
              send();
            },
            // Watched time is real time, so playback stays at normal speed.
            onPlaybackRateChange: (event: { data: number }) => { if (event.data !== 1) player.setPlaybackRate(1); },
            onError: () => setFailed(true),
          },
        });
        timer = window.setInterval(() => {
          if (!ready) return;
          state.time = player.getCurrentTime();
          state.duration = player.getDuration() || state.duration;
          send();
        }, 500);
        destroy = () => player.destroy();
      } else {
        const [id, hash] = videoId.split(':');
        const frame = target as HTMLIFrameElement;
        frame.src = `https://player.vimeo.com/video/${id}?dnt=1&playsinline=1${hash ? `&h=${hash}` : ''}`;
        frame.title = title;
        frame.allow = 'autoplay; fullscreen; picture-in-picture';
        frame.allowFullscreen = true;
        const player = new host.Vimeo.Player(frame);
        player.ready().then(async () => {
          state.duration = await player.getDuration();
          if (start.current > 0 && !nearEnd(start.current, state.duration)) await player.setCurrentTime(start.current).catch(() => {});
          else state.time = 0;
          send();
        }).catch(() => setFailed(true));
        player.on('timeupdate', (data: { seconds: number; duration: number }) => {
          state.time = data.seconds;
          state.duration = data.duration;
        });
        player.on('play', () => { state.playing = true; send(); });
        const stopped = (data: { seconds: number }) => { state.time = data.seconds; send(); state.playing = false; send(); };
        player.on('pause', stopped);
        player.on('ended', stopped);
        player.on('bufferstart', () => { state.playing = false; });
        player.on('bufferend', () => { void player.getPaused().then((paused: boolean) => { state.playing = !paused; }); });
        player.on('playbackratechange', (data: { playbackRate: number }) => {
          if (data.playbackRate !== 1) void player.setPlaybackRate(1).catch(() => {});
        });
        timer = window.setInterval(send, 500);
        destroy = () => { void player.destroy().catch(() => {}); };
      }
    }).catch(() => { if (!disposed) setFailed(true); });
    return () => {
      disposed = true;
      window.clearInterval(timer);
      destroy();
    };
  }, [provider, videoId, title]);

  return (
    <>
      <div ref={box} className="tr-video" data-testid="player-training-video" />
      {failed && (
        <p className="form-status form-status--error" role="alert">
          This video could not be played. Check your connection, or ask HABLAR to check the link.
        </p>
      )}
    </>
  );
}
