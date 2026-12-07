'use strict';
// The helper's saved settings and Input credentials (state.json).
const path = require('node:path');
const { stateDirectory, privateDirectory, readPrivateJson, atomicJson } = require('../shared/private-files.cjs');

class Store {
  constructor(directory = stateDirectory()) {
    this.directory = directory;
    this.file = path.join(directory, 'state.json');
    this.data = {};
    this.tail = Promise.resolve();
  }

  async load() {
    await privateDirectory(this.directory);
    try {
      const data = await readPrivateJson(this.file);
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid Work Louder settings');
      this.data = data;
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('Work Louder settings could not be read. No saved data was overwritten.');
    }
  }

  // Applies change to a copy and saves it. Updates run one at a time, in order.
  update(change) {
    const task = this.tail.then(async () => {
      const next = structuredClone(this.data);
      change(next);
      await atomicJson(this.file, next);
      this.data = next;
    });
    this.tail = task.catch(() => {});
    return task;
  }

  credentials() {
    return {
      get: async () => {
        const value = this.data.credentials;
        return typeof value?.applicationId === 'string' && typeof value?.token === 'string' ? { ...value } : null;
      },
      set: (credentials) => this.update((data) => {
        data.credentials = credentials;
        delete data.inputPermissionRevoked;
      }),
      delete: () => this.update((data) => {
        delete data.credentials;
        data.inputPermissionRevoked = true;
        data.inputAuthorizationAttempted = true;
      }),
    };
  }
}

module.exports = { Store };
