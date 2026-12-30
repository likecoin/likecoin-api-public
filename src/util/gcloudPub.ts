import { PubSub } from '@google-cloud/pubsub';
import { v4 as uuidv4 } from 'uuid';
import {
  ETH_NETWORK_NAME,
  PUBSUB_TOPIC_MISC,
  PUBSUB_TOPIC_WNFT,
} from '../constant';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const config = require('../../config/config');

const pubsub = new PubSub();
const topics = [
  PUBSUB_TOPIC_MISC,
  PUBSUB_TOPIC_WNFT,
];
const publisherWrapper = {};
const ethNetwork = ETH_NETWORK_NAME;

// A raw BigInt throws in JSON.stringify and would drop the whole message;
// non-finite numbers are normalized to null so downstream sinks (ElasticSearch
// dynamic mapping / BigQuery) get stable types.
function pubsubJSONReplacer(_key: string, value: unknown) {
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  return value;
}

topics.forEach((topic) => {
  publisherWrapper[topic] = pubsub.topic(topic, {
    batching: {
      maxMessages: config.GCLOUD_PUBSUB_MAX_MESSAGES || 10,
      maxMilliseconds: config.GCLOUD_PUBSUB_MAX_WAIT || 1000,
    },
  });
});

/* istanbul ignore next */
const publisher = {
  publish: async (publishTopic, req, obj) => {
    if (!config.GCLOUD_PUBSUB_ENABLE) return;
    Object.assign(obj, {
      '@timestamp': new Date().toISOString(),
      appServer: config.APP_SERVER || 'api-public',
      ethNetwork,
      uuidv4: uuidv4(),
    });
    if (req) {
      const {
        'x-likecoin-real-ip': likecoinRealIP,
      } = req.headers;
      let originalIP;
      if (likecoinRealIP) { // no req.auth exists if not user
        if (!req.auth) originalIP = req.headers['x-real-ip'];
      }
      Object.assign(obj, {
        requestIP: likecoinRealIP || req.headers['x-real-ip'] || req.ip,
        originalIP: originalIP || req.headers['x-original-ip'],
        agent: req.headers['x-likecoin-user-agent']
          || req.headers['x-ucbrowser-ua']
          || req.headers['user-agent'],
        requestUrl: req.originalUrl,
      });
    }

    const data = JSON.stringify(obj, pubsubJSONReplacer);
    const dataBuffer = Buffer.from(data);
    try {
      await publisherWrapper[publishTopic].publish(dataBuffer);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('ERROR:', err);
    }
  },
};

export default publisher;
