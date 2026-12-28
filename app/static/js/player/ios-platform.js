// iPhone/iPad WebKit detection, shared by the audio bridge and the PCM player.

export function isIosWebKit() {
  // dev flag: deliberately NOT sf_-prefixed — sf_* keys sync across devices
  try {
    if (localStorage.getItem("dev_force_ios_audio") === "true") return true;
  } catch {}
  const ua = navigator.userAgent || "";
  const platform = navigator.platform || "";
  if (/Android|Windows|Linux/i.test(ua)) return false;
  const isTouchMac = platform === "MacIntel" && (navigator.maxTouchPoints || 0) > 1;
  return /iPhone|iPad|iPod/i.test(ua) || /iPhone|iPad|iPod/i.test(platform) || isTouchMac;
}
