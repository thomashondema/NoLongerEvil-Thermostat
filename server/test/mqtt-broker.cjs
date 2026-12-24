'use strict';
// Run after npm run build. This test connects only to a private loopback listener.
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
  const broker = { mode, messages: [], accepted: 0, takeovers: 0, topics: [], clients: new Set(), active: new Map(), pending: [] };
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
      else if (p.cmd === 'publish') {
        broker.messages.push({topic: p.topic, payload: p.payload.toString()});
        if (p.qos === 1 && broker.mode !== 'noack') send({cmd:'puback', messageId:p.messageId});
      }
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

module.exports = { setup, until };
