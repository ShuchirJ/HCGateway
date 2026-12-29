// Reads an on/off setting that came out of get() in App.js.
//
// get() runs JSON.parse on what it reads, so a stored 'true' arrives as the
// boolean true, and a key that was never stored arrives as undefined. Comparing
// the result with the string 'true' is therefore always false.

const storedFlag = (value, fallback) => {
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return fallback;
};

module.exports = { storedFlag };
