const SETTINGS_SPEC = Object.freeze({
  maxQueue: { min: 0, max: 64 },
  maxSessions: { min: 1, max: 16 },
  idleMinutes: { min: 1, max: 1440 },
  timeoutSeconds: { min: 5, max: 1800 },
  waitSeconds: { min: 1, max: 1800 },
});
const SETTINGS_KEYS = Object.freeze(Object.keys(SETTINGS_SPEC));

export function isValidSettings(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const proto = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== null) return false;
  const keys = Reflect.ownKeys(obj);
  if (keys.length !== SETTINGS_KEYS.length) return false;
  for (const key of SETTINGS_KEYS) {
    if (!Object.hasOwn(obj, key)) return false;
    const value = obj[key];
    const { min, max } = SETTINGS_SPEC[key];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
      return false;
    }
  }
  return true;
}
