// Logs a caught error without leaking the access token in an RPC URL. Runs offline.
import { sanitiseError } from '@polygonlabs/maticjs';

try {
  // Stands in for any call that can fail with a URL in its message.
  throw new Error('request to https://rpc.example/v1?token=SECRET failed');
} catch (err) {
  // Clean the error before it reaches a log.
  console.error(sanitiseError(err)); // ...?token=*** failed
}
