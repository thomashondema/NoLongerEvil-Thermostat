'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const packet = require('mqtt-packet');
const { DeviceStateService } = require('../dist/services/DeviceStateService');
const { SubscriptionManager } = require('../dist/services/SubscriptionManager');
const { handleTransportSubscribe } = require('../dist/routes/nest/transport');
const { setup, until } = require('./mqtt-broker.cjs');

async function thermostat(t, initialDevice) {
  const { broker, config, manager, state } = await setup(t);
  config.homeAssistantDiscovery = true;
  state.listUserDevices = async () => [{ serial: 'LAB' }];
  state.getUserWeather = async () => null;
  const writes = [];
  state.upsertState = async (serial, key, revision, timestamp, value) => {
    writes.push({ key, revision, value });
  };
  const devices = new DeviceStateService(state);
  const subscriptions = new SubscriptionManager();
  t.after(() => subscriptions.shutdown());
  await devices.upsert('LAB', 'device.LAB', 3, 1000, initialDevice);
  await devices.upsert('LAB', 'shared.LAB', 7, 1000, {
    target_temperature_type: 'heat', target_temperature: 19.5,
  });
  await manager.initialize(state, devices, subscriptions);
  assert.ok(broker.topics.includes('nest/+/ha/+/set'));

  return async (preset, leaf) => {
    const { object_key, object_revision, object_timestamp } = await devices.get('LAB', 'device.LAB');
    const reply = new PassThrough();
    reply.writeHead = status => assert.equal(status, 200);
    await handleTransportSubscribe({ headers: {} }, reply, 'LAB', {
      chunked: true, objects: [{ object_key, object_revision, object_timestamp }],
    }, devices, subscriptions, state);

    writes.length = 0;
    broker.messages.length = 0;
    broker.active.get(config.clientId).write(packet.generate({
      cmd: 'publish', topic: 'nest/LAB/ha/preset/set', payload: preset, qos: 0,
    }));
    const message = field => broker.messages.find(m => m.topic === 'nest/LAB/ha/' + field)?.payload;
    await until(() => reply.writableEnded && message('occupancy') && message('eco'), 'Nest and HA replies');
    const [update] = JSON.parse(reply.read().toString()).objects;
    assert.equal(update.object_revision, object_revision + 1);
    assert.deepEqual(writes, [{ key: object_key, revision: update.object_revision, value: update.value }]);
    assert.equal(message('target_temperature'), '19.5');
    assert.equal(message('preset'), preset);
    assert.equal(message('occupancy'), preset === 'away' ? 'away' : 'home');
    if (leaf !== undefined) assert.equal(message('eco'), String(leaf));
    return update.value;
  };
}

test('Away and Home each send the waiting Nest one complete revision matching HA', async t => {
  const send = await thermostat(t, { auto_away: 0, away: false, current_humidity: 55 });
  assert.deepEqual(await send('away'), { auto_away: 2, away: true, current_humidity: 55 });
  assert.deepEqual(await send('home'), { auto_away: 0, away: false, current_humidity: 55 });
});

test('Home with a lit leaf stays Home and preserves the Nest automatic Eco setting', async t => {
  const initial = { leaf: true, eco: { mode: 'auto-eco' } };
  const send = await thermostat(t, initial);
  assert.deepEqual(await send('away', true), { ...initial, auto_away: 2, away: true });
  assert.deepEqual(await send('home', true), { ...initial, auto_away: 0, away: false });
});

test('Home clears the manual Eco override after Away', async t => {
  const send = await thermostat(t, { away: false });
  const eco = await send('eco', true);
  assert.equal(eco.eco.mode, 'manual-eco');
  assert.deepEqual(await send('away', true), { ...eco, auto_away: 2, away: true });
  const home = await send('home', false);
  assert.equal(home.eco.mode, 'schedule');
});
