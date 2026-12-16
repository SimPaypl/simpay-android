import { ConfigError, loadConfig } from "./config.js";
import { consoleLogger as log } from "./log.js";
import { createSessionClient } from "./mobileSession.js";
import { OrderStore } from "./orders.js";
import { createMerchantServer } from "./server.js";
import { createSimPayStub } from "./stub/simpayStub.js";

let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig();
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(`Configuration error: ${error.message}`);
    process.exit(1);
  }
  throw error;
}

const merchant = createMerchantServer({
  config,
  orders: new OrderStore(),
  issueSession: createSessionClient({
    apiBaseUrl: config.simpay.apiBaseUrl,
    serviceId: config.simpay.serviceId,
    apiKey: config.simpay.apiKey,
  }),
  // Your fulfilment: ship, grant access, send the e-mail. Runs once per order.
  fulfil: (order) => log.info("order.fulfilled", { order: order.id }),
  log,
});

merchant.listen(config.port, config.host, () => {
  log.info("merchant.listening", { url: `http://${config.host}:${config.port}`, mode: config.mode });
});

if (config.mode === "stub") {
  const stub = createSimPayStub({
    serviceId: config.simpay.serviceId,
    apiKey: config.simpay.apiKey,
    ipnKey: config.simpay.ipnKey,
    ipnUrl: `http://127.0.0.1:${config.port}/ipn`,
    log,
  });
  // The Android emulator reaches the host's loopback as 10.0.2.2, so the stub binds
  // like the merchant server does.
  stub.server.listen(config.stubPort, config.host, () => {
    log.info("stub.listening", {
      url: `http://${config.host}:${config.stubPort}`,
      serviceId: config.simpay.serviceId,
      note: "SimPay stub: no real payments",
    });
  });
}
