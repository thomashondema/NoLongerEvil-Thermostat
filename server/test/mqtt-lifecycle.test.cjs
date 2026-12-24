'use strict';
// Run after npm run build. This test connects only to a private loopback listener.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { MqttClient } = require('mqtt');
const packet = require('mqtt-packet');
const { IntegrationManager } = require('../dist/integrations/IntegrationManager');

async function until(predicate, description) {
  for (let i = 0; i < 150; i++) {
    if (predicate()) return;
    await delay(10);
  }
  assert.fail('Timed out waiting for ' + description);
}

async function setup(t, mode = 'online') {
  const broker = { mode, accepted: 0, takeovers: 0, topics: [], clients: new Set(), active: new Map(), pending: [] };
  const server = net.createServer(socket => {
    const parser = packet.parser();
    const send = p => { if (!socket.destroyed) socket.write(packet.generate(p)); };
    socket.on('error', () => {});
    socket.on('data', data => parser.parse(data));
    parser.on('packet', p => {
      if (p.cmd === 'connect') {
        const accept = () => {
          if (socket.destroyed) return;
          const previous = broker.active.get(p.clientId);
          if (previous && !previous.destroyed) {
            broker.takeovers++;
            previous.destroy();
          }
          broker.active.set(p.clientId, socket);
          broker.accepted++;
          socket.once('close', () => {
            if (broker.active.get(p.clientId) === socket) broker.active.delete(p.clientId);
          });
          send({cmd:'connack', returnCode:0});
        };
        if (broker.mode === 'hold') broker.pending.push(accept);
        else if (broker.mode === 'reject') {
          send({cmd:'connack', returnCode:3});
          socket.end();
        } else if (broker.mode === 'drop') socket.end();
        else accept();
      } else if (p.cmd === 'subscribe') {
        broker.topics.push(...p.subscriptions.map(s => s.topic));
        send({cmd:'suback', messageId:p.messageId, granted:p.subscriptions.map(() => broker.mode === 'deny' ? 128 : 1)});
      } else if (p.cmd === 'disconnect') socket.end();
      else if (p.cmd === 'pingreq') send({cmd:'pingresp'});
      else if (p.cmd === 'publish' && p.qos === 1 && broker.mode !== 'noack') send({cmd:'puback', messageId:p.messageId});
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const config = {brokerUrl:'mqtt://127.0.0.1:' + server.address().port, clientId:'test-nle'};
  const manager = new IntegrationManager();
  const state = {
    getAllEnabledMqttIntegrations: async () => [{ userId:'test', config:{...config} }],
    listUserDevices: async () => [], getSharedWithMe: async () => []
  };
  // Speed up the real MQTT.js reconnect timer, keeping client and broker logic intact.
  const connect = MqttClient.prototype.connect;
  t.mock.method(MqttClient.prototype, 'connect', function (...args) {
    broker.clients.add(this);
    if (this.options.reconnectPeriod) this.options.reconnectPeriod = 100;
    return connect.apply(this, args);
  });
  t.after(async () => {
    clearInterval(manager.watchInterval);
    for (const i of manager.integrations.values()) clearInterval(i.deviceWatchInterval);
    for (const c of broker.clients) if (!c.disconnecting && !c.disconnected) c.end(true);
    for (const s of broker.active.values()) s.destroy();
    server.close();
  });
  return {broker, manager, config, state, start: () => manager.initialize(state, { getAllForDevice: async () => ({}) }, {}), poll: () => manager.checkForChanges()};
}

test('recovery after three failed starts has one owner and no session takeovers', {timeout:4000}, async t => {
  const {broker, manager, start, poll} = await setup(t, 'reject');
  await start();
  await poll();
  await poll();
  assert.equal(manager.getActiveCount(), 0);
  broker.mode = 'online';
  await poll();
  await delay(330);
  t.diagnostic('accepted=' + broker.accepted + ' takeovers=' + broker.takeovers);
  assert.equal(broker.takeovers, 0);
  assert.equal(broker.accepted, 1);
  assert.equal(manager.getActiveCount(), 1);
  assert.equal(broker.topics.length, 2);
  await manager.shutdown();
});
test('unchanged first poll keeps the original connection and normal reconnect still resubscribes', {timeout:4000}, async t => {
  const {broker, manager, start, poll, config} = await setup(t);
  await start();
  await poll();
  assert.equal(broker.accepted, 1);
  broker.active.get(config.clientId).destroy();
  await until(() => broker.topics.length >= 4, 'automatic resubscription');
  await poll();
  assert.equal(broker.accepted, 2);
  assert.deepEqual(broker.topics.slice(2).sort(), ['nest/+/device/+/set', 'nest/+/shared/+/set']);
  assert.equal(broker.takeovers, 0);
  await manager.shutdown();
});
test('polls cannot race while the first attempt is waiting for CONNACK', {timeout:4000}, async t => {
  const {broker, manager, start, poll} = await setup(t, 'reject');
  await start();
  broker.mode = 'hold';
  const work = Promise.all([poll(), poll(), poll()]);
  await until(() => broker.pending.length, 'deferred connection');
  await delay(25);
  broker.mode = 'online';
  for (const accept of broker.pending) accept();
  await work;
  assert.equal(broker.pending.length, 1);
  assert.equal(broker.takeovers, 0);
  await manager.shutdown();
});
test('a socket closed before CONNACK frees the setup slot', {timeout:3000}, async t => {
  const {broker, manager, start, poll} = await setup(t, 'drop');
  await start();
  assert.equal(manager.getActiveCount(), 0);
  broker.mode = 'online';
  await poll();
  await delay(145);
  assert.equal(broker.accepted, 1);
  assert.equal(broker.takeovers, 0);
  await manager.shutdown();
});
test('failed subscription releases the connected client before retry', {timeout:3000}, async t => {
  const {broker, manager, start, poll} = await setup(t, 'deny');
  await start();
  assert.equal(manager.getActiveCount(), 0);
  await until(() => broker.active.size === 0, 'denied client shutdown');
  broker.mode = 'online';
  await poll();
  assert.equal(manager.getActiveCount(), 1);
  assert.equal(broker.takeovers, 0);
  await manager.shutdown();
});
test('shutdown waits for a pending poll and leaves no new clients', {timeout:3000}, async t => {
  const {broker, manager, start, poll} = await setup(t, 'reject');
  await start();
  broker.mode = 'hold';
  const work = poll();
  await until(() => broker.pending.length, 'deferred connection');
  const stop = manager.shutdown();
  broker.mode = 'online';
  for (const accept of broker.pending) accept();
  await Promise.all([stop, work]);
  await poll();
  assert.equal(manager.getActiveCount(), 0);
  await until(() => broker.active.size === 0, 'client shutdown');
});
test('a real settings change and disabling the integration each retire the old client', {timeout:3000}, async t => {
  const {broker, manager, start, poll, state, config} = await setup(t);
  await start();
  config.topicPrefix = 'updated';
  await poll();
  await poll();
  assert.equal(broker.accepted, 2);
  assert.equal(broker.topics.length, 4);
  assert.equal(broker.takeovers, 0);
  state.getAllEnabledMqttIntegrations = async () => [];
  await poll();
  assert.equal(manager.getActiveCount(), 0);
  await until(() => broker.active.size === 0, 'client shutdown');
  await manager.shutdown();
});
test('stopping an offline device does not queue availability and wait for the broker', {timeout:1800}, async t => {
  const {broker, manager, start, config, state} = await setup(t);
  state.listUserDevices = async () => [{serial:'dummy'}];
  await start();
  broker.mode = 'reject';
  const client = [...broker.clients][0];
  const offline = once(client, 'offline');
  broker.active.get(config.clientId).destroy();
  await offline;
  await manager.shutdown();
  await delay(155);
  assert.equal(manager.getActiveCount(), 0);
  assert.equal(client.disconnected, true);
  assert.equal(broker.accepted, 1);
});
test('shutdown is bounded when the broker stops acknowledging availability', {timeout:4000}, async t => {
  const {broker, manager, start, state} = await setup(t);
  state.listUserDevices = async () => [{serial:'dummy'}];
  await start();
  broker.mode = 'noack';
  await manager.shutdown();
  await until(() => broker.active.size === 0, 'unacknowledged client shutdown');
  assert.equal(manager.getActiveCount(), 0);
});
