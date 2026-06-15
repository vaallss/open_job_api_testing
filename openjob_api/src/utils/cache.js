const redis = require('redis');

const client = redis.createClient({
  socket: {
    host: process.env.REDIS_HOST || '127.0.0.1',
    port: parseInt(process.env.REDIS_PORT || '6379', 10),
    reconnectStrategy: (retries) => {
      // Limit reconnection retries so we don't spam or hang
      if (retries > 5) {
        return new Error('Redis connection failed permanently');
      }
      return Math.min(retries * 500, 3000); // Exponential backoff up to 3s
    }
  },
  password: process.env.REDIS_PASSWORD || undefined
});

let isConnected = false;

client.on('connect', () => {
  isConnected = true;
});

client.on('ready', () => {
  isConnected = true;
});

client.on('error', (err) => {
  // Silent error log or single error log to avoid spamming the console
  console.warn('Redis Client Connection Warning:', err.message || err);
  isConnected = false;
});

client.on('end', () => {
  isConnected = false;
});

// Start connecting immediately in background
client.connect().catch(err => {
  console.warn('Initial Redis connection failed, caching disabled:', err.message || err);
  isConnected = false;
});

const get = async (key) => {
  if (!isConnected) return null;
  try {
    const data = await client.get(key);
    return data ? JSON.parse(data) : null;
  } catch (error) {
    console.error(`Failed to get key ${key} from Redis:`, error);
    return null;
  }
};

const set = async (key, value, ttlSeconds = 3600) => {
  if (!isConnected) return;
  try {
    await client.set(key, JSON.stringify(value), {
      EX: ttlSeconds
    });
  } catch (error) {
    console.error(`Failed to set key ${key} in Redis:`, error);
  }
};

const del = async (key) => {
  if (!isConnected) return;
  try {
    await client.del(key);
  } catch (error) {
    console.error(`Failed to delete key ${key} from Redis:`, error);
  }
};

const delPattern = async (pattern) => {
  if (!isConnected) return;
  try {
    const keys = await client.keys(pattern);
    if (keys.length > 0) {
      await client.del(keys);
    }
  } catch (error) {
    console.error(`Failed to delete pattern ${pattern} from Redis:`, error);
  }
};

module.exports = {
  get,
  set,
  del,
  delPattern
};

