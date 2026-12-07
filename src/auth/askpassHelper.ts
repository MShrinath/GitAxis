import * as http from 'http';

function fail(): never {
  process.exit(1);
}

function main(): void {
  const portRaw = process.env.GITAXIS_ASKPASS_PORT;
  const token = process.env.GITAXIS_ASKPASS_TOKEN;

  if (!portRaw || !token) {
    fail();
  }

  const port = Number.parseInt(portRaw, 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    fail();
  }

  const prompt = process.argv[2] ?? '';
  const payload = JSON.stringify({ prompt });

  const req = http.request(
    {
      hostname: '127.0.0.1',
      port,
      path: '/askpass',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload, 'utf8'),
        'X-GitAxis-Token': token,
      },
      timeout: 5000,
    },
    res => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        if (res.statusCode !== 200) {
          fail();
        }
        const value = Buffer.concat(chunks).toString('utf8');
        if (!value) {
          fail();
        }
        process.stdout.write(`${value}\n`, () => {
          process.exit(0);
        });
      });
    }
  );

  req.on('timeout', () => {
    req.destroy();
    fail();
  });

  req.on('error', () => {
    fail();
  });

  req.write(payload);
  req.end();
}

main();
