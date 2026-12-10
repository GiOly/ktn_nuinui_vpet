/**
 * Zero-API-key Weather & IP Geolocation service (Open-Meteo + ipwho.is).
 * Mirrors dsh-pet's environment module:
 *   - Auto-detects coarse city via egress IP (or uses manual city override)
 *   - Fetches temperature, apparent temperature, humidity, wind speed, and WMO weather icon
 *   - Produces both user-facing bubble text and truthful AI system-prompt context line
 */

const WMO_MAP = {
  0: { icon: '☀️', zh: '晴朗', ja: '快晴' },
  1: { icon: '🌤️', zh: '大部晴朗', ja: '晴れ' },
  2: { icon: '⛅', zh: '多云', ja: '一部曇り' },
  3: { icon: '☁️', zh: '阴天', ja: '曇り' },
  45: { icon: '🌫️', zh: '有雾', ja: '霧' },
  48: { icon: '🌫️', zh: '冻雾', ja: '着氷性の霧' },
  51: { icon: '🌦️', zh: '毛毛雨', ja: '霧雨' },
  53: { icon: '🌦️', zh: '小雨', ja: '小雨' },
  55: { icon: '🌧️', zh: '中雨', ja: '雨' },
  61: { icon: '🌦️', zh: '小雨', ja: '弱い雨' },
  63: { icon: '🌧️', zh: '中雨', ja: '雨' },
  65: { icon: '⛈️', zh: '大雨', ja: '強い雨' },
  71: { icon: '🌨️', zh: '小雪', ja: '小雪' },
  73: { icon: '❄️', zh: '中雪', ja: '雪' },
  75: { icon: '❄️', zh: '大雪', ja: '大雪' },
  80: { icon: '🌦️', zh: '阵雨', ja: 'にわか雨' },
  81: { icon: '🌧️', zh: '中阵雨', ja: '強いにわか雨' },
  95: { icon: '⛈️', zh: '雷阵雨', ja: '雷雨' }
};

function describeWmo(code) {
  return WMO_MAP[code] || { icon: '🌤️', zh: '多云', ja: '曇り' };
}

async function fetchJson(url, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export function createWeatherService({ getConfig }) {
  let cached = null; // { city, coarse, lat, lon, temp, apparent, humidity, wind, icon, descZh, descJa, fetchedAt }

  async function resolveLocation(manualCity) {
    if (manualCity && manualCity.trim()) {
      const q = encodeURIComponent(manualCity.trim());
      const geo = await fetchJson(`https://geocoding-api.open-meteo.com/v1/search?name=${q}&count=1&language=zh&format=json`);
      const first = geo?.results?.[0];
      if (!first) throw new Error(`找不到城市：${manualCity}`);
      return {
        city: first.name,
        lat: first.latitude,
        lon: first.longitude,
        coarse: false
      };
    }

    // Coarse IP geolocation (no key required)
    try {
      const ip = await fetchJson('https://ipwho.is/');
      if (ip?.success && Number.isFinite(ip.latitude) && Number.isFinite(ip.longitude)) {
        return {
          city: ip.city || ip.region || '当前位置',
          lat: ip.latitude,
          lon: ip.longitude,
          coarse: true
        };
      }
    } catch {
      // Fallback to ipapi.co
    }
    const ip2 = await fetchJson('https://ipapi.co/json/');
    if (Number.isFinite(ip2?.latitude) && Number.isFinite(ip2?.longitude)) {
      return {
        city: ip2.city || ip2.region || '当前位置',
        lat: ip2.latitude,
        lon: ip2.longitude,
        coarse: true
      };
    }
    throw new Error('IP 定位失败，请在设置中手动填写城市名');
  }

  async function refresh(overrideCity = null) {
    const cfg = getConfig();
    const cityInput = overrideCity !== null ? overrideCity : (cfg.environment?.city || '');
    const loc = await resolveLocation(cityInput);
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${loc.lat}&longitude=${loc.lon}` +
      `&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m&timezone=auto`;
    const data = await fetchJson(url);
    const cur = data?.current || {};
    const wmo = describeWmo(cur.weather_code);
    cached = {
      city: loc.city,
      coarse: loc.coarse,
      lat: loc.lat,
      lon: loc.lon,
      temp: cur.temperature_2m,
      apparent: cur.apparent_temperature,
      humidity: cur.relative_humidity_2m,
      wind: cur.wind_speed_10m,
      icon: wmo.icon,
      descZh: wmo.zh,
      descJa: wmo.ja,
      fetchedAt: Date.now()
    };
    return cached;
  }

  function formatBubble(env = cached, lang = 'zh') {
    if (!env) {
      return lang === 'ja' ? '天気データはまだ取得できてないっす～' : '这次没查到天气呢，稍后再试试吧～';
    }
    if (lang === 'ja') {
      return `${env.icon} ${env.city}：${env.descJa} ${env.temp}°C（体感 ${env.apparent}°C · 湿度 ${env.humidity}% · 風速 ${env.wind}km/h）`;
    }
    return `${env.icon} ${env.city} · ${env.descZh} ${env.temp}°C（体感 ${env.apparent}°C｜湿度 ${env.humidity}%｜风速 ${env.wind}km/h）`;
  }

  function getAiContextLine() {
    if (!cached) return '当下环境：天气暂未查询。';
    const note = cached.coarse ? '（IP 粗估位置，不一定准）' : '';
    return `当下环境：${cached.city}${note}，${cached.descZh}，气温 ${cached.temp}°C，体感 ${cached.apparent}°C，湿度 ${cached.humidity}%，风速 ${cached.wind} km/h。`;
  }

  return {
    refresh,
    getCached: () => cached,
    formatBubble,
    getAiContextLine
  };
}
