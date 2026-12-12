export async function getMusicMic(): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('這個瀏覽器沒有麥克風');
  }
  if (!window.isSecureContext) {
    throw new Error('麥克風需要 HTTPS 或本機頁面');
  }
  const attempts: MediaStreamConstraints[] = [
    {
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
      },
    },
    {
      audio: {
        echoCancellation: { ideal: false },
        noiseSuppression: { ideal: false },
        autoGainControl: { ideal: false },
      },
    },
    { audio: true },
  ];
  let last: unknown;
  for (const constraints of attempts) {
    try {
      return await navigator.mediaDevices.getUserMedia(constraints);
    } catch (error) {
      last = error;
    }
  }
  const message = last instanceof Error ? last.message : '';
  if (/denied|permission/i.test(message)) throw new Error('麥克風權限被拒絕');
  throw new Error('無法開啟麥克風');
}

export function stopStream(stream: MediaStream | null) {
  stream?.getTracks().forEach((track) => track.stop());
}
