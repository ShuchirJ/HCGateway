// A token refresh can fail for two very different reasons. The server refusing
// the refresh token ends the session. The phone being offline says nothing about
// the session, and it happens every time a refresh fires with no network.
const refreshFailureEndsSession = (err) => {
  const status = err && err.response && err.response.status;
  return status === 400 || status === 401 || status === 403;
};

module.exports = { refreshFailureEndsSession };
