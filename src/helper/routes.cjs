'use strict';
// The helper's POST requests. Each takes the parsed JSON body and returns the JSON reply.
const { alive } = require('../shared/processes.cjs');
const { compareVersions } = require('../shared/version.cjs');

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const CONNECTION_ID = /^[0-9a-f-]{36}$/;

// helper: { version, controller, store, leases, deviceBusy(), openSetup(), beginUpgrade() }
function postRoutes(helper) {
  const { controller, store, leases } = helper;

  // Records the first time setup is opened. Returns true only that first time, also when
  // several windows ask at once: the claim is taken before the save is awaited.
  let setupClaimed = false;
  async function firstSetupOpen() {
    if (setupClaimed || store.data.setupOpened === true) return false;
    setupClaimed = true;
    try {
      await store.update((data) => { data.setupOpened = true; });
    } catch (error) {
      setupClaimed = false;
      throw error;
    }
    return true;
  }

  return {
    // A newer plugin asks this helper to stop so it can start its own.
    '/upgrade': async (input) => {
      if (compareVersions(input?.version, helper.version) <= 0) throw new HttpError(412, 'The running helper is already this version or newer');
      if (helper.deviceBusy()) throw new HttpError(409, 'Pairing or a layer write is still in progress');
      helper.beginUpgrade();
      return { stopping: true };
    },
    '/event': async (input) => {
      controller.receive(input);
      return {};
    },
    '/pair': () => controller.pair(),
    '/layer/offer': (input) => controller.claimLayerOffer(input?.manual ?? false),
    '/layer/decision': (input) => controller.decideLayer(input),
    '/choose-device': (input) => controller.chooseDevice(input.id),
    '/settings': (input) => controller.configure(input),
    '/setup-open': async () => {
      await firstSetupOpen();
      await helper.openSetup();
      return { opened: true };
    },
    // The first lease after install also opens setup once.
    '/lease': async (input) => {
      if (typeof input.id !== 'string' || !CONNECTION_ID.test(input.id) || !alive(input.pid)) throw new Error('Invalid Cursor connection');
      leases.renew(input.id, input.pid);
      if (await firstSetupOpen()) await helper.openSetup().catch((error) => controller.fault(error));
      return { permission: controller.client?.permissionRevoked ? 'revoked' : undefined, lastError: controller.lastError ?? null };
    },
    '/release': async (input) => {
      leases.delete(input.id);
      return {};
    },
  };
}

module.exports = { HttpError, postRoutes };
