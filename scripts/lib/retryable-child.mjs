/** Attach one-shot success/failure handlers to a spawned child process. */
export function watchRetryableChild(child, { onSuccess, onFailure }) {
  let settled = false;
  const settle = (success, failure) => {
    if (settled) return;
    settled = true;
    if (success) onSuccess();
    else onFailure(failure);
  };

  child.once("error", (error) => settle(false, { type: "error", error }));
  child.once("exit", (code) => {
    if (code === 0) settle(true, null);
    else settle(false, { type: "exit", code });
  });
}
