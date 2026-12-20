// Tiny user-agent reader for visitor analytics: device, browser, operating system, and "is this a bot".
// Deliberately small and dependency free. Unknown things come back as 'Other', never as an error.
const BOT_RE = /bot|crawl|spider|slurp|facebookexternalhit|preview|monitor|uptime|lighthouse|headless|python-requests|curl\/|wget|axios|node-fetch|go-http|java\/|httpclient|pingdom|gtmetrix/i;

function parseUA(ua) {
  const s = String(ua || '').slice(0, 400);
  if (!s || BOT_RE.test(s)) return { bot: true, device: 'Other', browser: 'Other', os: 'Other' };

  let device = 'Desktop';
  if (/ipad|tablet|playbook|silk|(android(?!.*mobile))/i.test(s)) device = 'Tablet';
  else if (/mobi|iphone|ipod|android|windows phone/i.test(s)) device = 'Mobile';

  let os = 'Other';
  if (/windows phone/i.test(s)) os = 'Windows Phone';
  else if (/android/i.test(s)) os = 'Android';
  else if (/iphone|ipad|ipod/i.test(s)) os = 'iOS';
  else if (/windows/i.test(s)) os = 'Windows';
  else if (/mac os x|macintosh/i.test(s)) os = 'macOS';
  else if (/cros/i.test(s)) os = 'ChromeOS';
  else if (/linux/i.test(s)) os = 'Linux';

  // Order matters: many browsers also say "Chrome" or "Safari" in their string.
  let browser = 'Other';
  if (/instagram/i.test(s)) browser = 'Instagram app';
  else if (/fban|fbav|fb_iab|fbios/i.test(s)) browser = 'Facebook app';
  else if (/edg(e|a|ios)?\//i.test(s)) browser = 'Edge';
  else if (/opr\/|opera|opios/i.test(s)) browser = 'Opera';
  else if (/samsungbrowser/i.test(s)) browser = 'Samsung Internet';
  else if (/ucbrowser|ucweb/i.test(s)) browser = 'UC Browser';
  else if (/miuibrowser/i.test(s)) browser = 'Mi Browser';
  else if (/firefox|fxios/i.test(s)) browser = 'Firefox';
  else if (/; wv\)|webview/i.test(s)) browser = 'In-app browser';
  else if (/crios|chrome|chromium/i.test(s)) browser = 'Chrome';
  else if (/safari/i.test(s)) browser = 'Safari';

  return { bot: false, device, browser, os };
}

module.exports = { parseUA };
