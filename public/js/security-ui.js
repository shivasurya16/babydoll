import { trackerLock } from "./tracker-lock.js";

export const securityUI = Object.freeze({
  setPin() { trackerLock.openSetupFromSettings(); },
  changePin() { trackerLock.openChangePin(); },
  removePin() { trackerLock.openRemovePin(); },
  lock() { trackerLock.lock("manual"); },
});
