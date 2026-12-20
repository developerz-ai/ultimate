// Single responsibility: what one tab's `Emulation` domain has been told, and its undo. The run's
// file tab is shared by every test of a file, so a test that narrowed the window, switched scripts
// off or turned touch on would hand that to the next test: `restoreEmulation()` puts back exactly
// what was overridden, and sends nothing for a tab nothing overrode.

type Send = (method: string, params: Record<string, unknown>) => Promise<unknown>;

export interface TabEmulation {
  /** `Emulation.setDeviceMetricsOverride`, remembered. */
  viewport(metrics: Record<string, unknown>): Promise<void>;
  /** `Emulation.setScriptExecutionDisabled`, remembered while scripts are off. */
  scripting(enabled: boolean): Promise<void>;
  /** Touch emulation on, once per tab until a restore turns it off. */
  touch(): Promise<void>;
  /** Every override undone, through `quiet` — a reset is no test's use of the tab. */
  restore(): Promise<void>;
}

export function tabEmulation(send: Send, quiet: Send): TabEmulation {
  let metrics = false;
  let scriptsOff = false;
  let touchOn = false;
  return {
    async viewport(override) {
      await send('Emulation.setDeviceMetricsOverride', override);
      metrics = true;
    },
    async scripting(enabled) {
      await send('Emulation.setScriptExecutionDisabled', { value: !enabled });
      scriptsOff = !enabled;
    },
    async touch() {
      if (touchOn) return;
      await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
      touchOn = true;
    },
    async restore() {
      if (metrics) {
        await quiet('Emulation.clearDeviceMetricsOverride', {});
        metrics = false;
      }
      if (scriptsOff) {
        await quiet('Emulation.setScriptExecutionDisabled', { value: false });
        scriptsOff = false;
      }
      if (touchOn) {
        await quiet('Emulation.setTouchEmulationEnabled', { enabled: false });
        touchOn = false;
      }
    },
  };
}
