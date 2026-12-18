/** Run a CLI entry point without overriding an exit code set by successful work. */
export async function runCli(main, { processRef = process, logger = console } = {}) {
  try {
    await main();
  } catch (error) {
    logger.error(error);
    processRef.exitCode = 1;
  }
}
