/**
 * Resolves electron-builder CLI flags and environment variables for:
 *  1. Microsoft Azure Artifact / Trusted Signing (satisfies Windows 11 Smart App Control)
 *  2. Standard Authenticode PFX / SignPath certificates (`CSC_LINK` / `WIN_CSC_LINK`)
 *  3. Microsoft Store `.appx` / `.msix` packaging (signed free by Microsoft Store upon upload)
 *  4. Unsigned local/CI fallback when no signing secrets are configured yet
 */
export function resolveWindowsBuildPlan({
  targets = ['nsis'],
  arch = 'x64',
  env = process.env,
} = {}) {
  const cleanTargets = (Array.isArray(targets) ? targets : [targets])
    .map((t) => String(t || '').trim())
    .filter(Boolean);

  const hasAzureSigning = Boolean(
    env.AZURE_TRUSTED_SIGNING_ENDPOINT &&
      env.AZURE_CODE_SIGNING_ACCOUNT &&
      env.AZURE_CERT_PROFILE &&
      env.AZURE_PUBLISHER_NAME
  );

  const hasPfxSigning = Boolean(
    (env.CSC_LINK || env.WIN_CSC_LINK) &&
      (env.CSC_KEY_PASSWORD !== undefined || env.WIN_CSC_KEY_PASSWORD !== undefined)
  );

  const cliArgs = ['--win', ...cleanTargets, `--${arch}`, '--publish', 'never'];
  const outEnv = { ...env };
  let signingMode = 'unsigned';

  if (hasAzureSigning) {
    signingMode = 'azure-trusted-signing';
    delete outEnv.CSC_IDENTITY_AUTO_DISCOVERY;
    cliArgs.push(
      `-c.win.azureSignOptions.endpoint=${env.AZURE_TRUSTED_SIGNING_ENDPOINT}`,
      `-c.win.azureSignOptions.codeSigningAccountName=${env.AZURE_CODE_SIGNING_ACCOUNT}`,
      `-c.win.azureSignOptions.certificateProfileName=${env.AZURE_CERT_PROFILE}`,
      `-c.win.azureSignOptions.publisherName=${env.AZURE_PUBLISHER_NAME}`
    );
  } else if (hasPfxSigning) {
    signingMode = 'pfx-certificate';
    delete outEnv.CSC_IDENTITY_AUTO_DISCOVERY;
  } else {
    signingMode = 'unsigned';
    outEnv.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
    cliArgs.push('-c.win.signExecutable=false');
  }

  // Optional Microsoft Partner Center overrides for Microsoft Store AppX/MSIX submission
  if (env.APPX_IDENTITY_NAME) {
    cliArgs.push(`-c.appx.identityName=${env.APPX_IDENTITY_NAME}`);
  }
  if (env.APPX_PUBLISHER) {
    cliArgs.push(`-c.appx.publisher=${env.APPX_PUBLISHER}`);
  }
  if (env.APPX_PUBLISHER_DISPLAY_NAME) {
    cliArgs.push(`-c.appx.publisherDisplayName=${env.APPX_PUBLISHER_DISPLAY_NAME}`);
  }

  return {
    signingMode,
    targets: cleanTargets,
    cliArgs,
    env: outEnv,
  };
}
