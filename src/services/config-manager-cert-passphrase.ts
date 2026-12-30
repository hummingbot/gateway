import { logger } from './logger';

const argvParser = require('minimist');
const PASSPHRASE_ARGUMENT = 'passphrase';
const PASSPHRASE_ENV = 'GATEWAY_PASSPHRASE';

export namespace ConfigManagerCertPassphrase {
  // this adds a level of indirection so we can test the code
  export const bindings = {
    _exit: process.exit,
  };

  /**
   * The passphrase from --passphrase or GATEWAY_PASSPHRASE, or undefined when neither is set.
   * Does not log or exit — for callers that only want to inspect it (e.g. the startup
   * strength warning, hummingbot/gateway#779).
   */
  export const getPassphrase = (): string | undefined => {
    const argv = argvParser(process.argv, { string: [PASSPHRASE_ARGUMENT] });
    if (argv[PASSPHRASE_ARGUMENT]) {
      return argv[PASSPHRASE_ARGUMENT];
    } else if (process.env[PASSPHRASE_ENV]) {
      return process.env[PASSPHRASE_ENV];
    }
    return undefined;
  };

  /**
   * Read the passphrase for SSL/startup from command line or environment.
   * This is used for server initialization, SSL certificates, and wallet encryption.
   */
  export const readPassphrase = (): string | undefined => {
    const passphrase = getPassphrase();
    if (passphrase) {
      return passphrase;
    }

    // the compiler does not know that bindings._exit() will end the function
    // so we need a return to satisfy the compiler checks
    logger.error(
      `The passphrase has to be provided by argument (--${PASSPHRASE_ARGUMENT}=XXX) or in an env variable (export ${PASSPHRASE_ENV}=XXX)`,
    );
    bindings._exit();
    return;
  };

  /**
   * Read the wallet encryption key.
   * Uses the passphrase for wallet encryption.
   */
  export const readWalletKey = (): string | undefined => {
    return readPassphrase();
  };
}
