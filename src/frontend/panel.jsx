// Wall acknowledgement panel (UI Kit), on work items. It shows the signed-in person
// only their own crossing of this project's wall, and lets them acknowledge it.

import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Button, Inline, Lozenge, SectionMessage, Spinner, Stack, Strong, Text } from '@forge/react';
import { invoke } from '@forge/bridge';

const fmt = (iso) => (iso ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : '');

async function call(name) {
  const result = await invoke(name);
  if (result?.error) throw new Error(result.error.message);
  return result?.data;
}

const App = () => {
  const [state, setState] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = () =>
    call('panelState')
      .then(setState)
      .catch((e) => setError(e.message));
  useEffect(() => {
    load();
  }, []);

  const acknowledge = async () => {
    setBusy(true);
    setError(null);
    try {
      await call('acknowledge');
      await load();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  if (error) return <SectionMessage appearance="error" title="Wall could not load"><Text>{error}</Text></SectionMessage>;
  if (!state) return <Spinner label="Loading" />;
  if (!state.walled) return <Text>This project has no wall.</Text>;

  const c = state.crossing;
  return (
    <Stack space="space.150">
      <Inline space="space.100" alignBlock="center">
        <Strong>{state.codeName ? `${state.codeName} · ` : ''}{state.projectKey} is behind a wall</Strong>
        {c?.acknowledgedAt ? <Lozenge appearance="success">Acknowledged</Lozenge> : null}
      </Inline>
      {!c ? (
        <Text>You have no recorded crossing for this project. If you can see it, Wall shows that to its admins as an unrecorded crossing.</Text>
      ) : c.acknowledgedAt ? (
        <Text>You were brought over the wall on {fmt(c.obtainedAt)} and acknowledged your duties on {fmt(c.acknowledgedAt)}.{c.expiresAt ? ` Your access is recorded until ${fmt(c.expiresAt)}.` : ''}</Text>
      ) : (
        <Stack space="space.100">
          <Text>You were brought over the wall on {fmt(c.obtainedAt)}. Reason recorded: {c.reason}{c.expiresAt ? ` Until ${fmt(c.expiresAt)}.` : ''}</Text>
          <SectionMessage appearance="information" title="Please read and acknowledge">
            <Text>{state.statement}</Text>
          </SectionMessage>
          <Inline>
            <Button appearance="primary" isDisabled={busy} onClick={acknowledge}>{busy ? 'Recording…' : 'I acknowledge'}</Button>
          </Inline>
          <Text>Your acknowledgement is written to Wall's ledger with the time and a fingerprint of this exact text.</Text>
        </Stack>
      )}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
