// Rules for staff email + password logins.
const BCRYPT_ROUNDS = 12;

const isValidEmail = (e) =>
    typeof e === 'string' && e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e);

// Returns an error message, or null when the password is acceptable.
// The owner chooses the password, so keep the rules plain: long enough, not guessable from the email.
function validatePassword(pw, email) {
    if (typeof pw !== 'string') return 'Password is required';
    if (pw.length < 8) return 'Password must be at least 8 characters';
    if (Buffer.byteLength(pw, 'utf8') > 72) return 'Password is too long (72 characters at most)';
    if (!/[A-Za-z]/.test(pw) || !/[0-9]/.test(pw)) return 'Password needs at least one letter and one number';
    const lower = pw.toLowerCase();
    const local = String(email || '').split('@')[0].toLowerCase();
    if (local && local.length >= 4 && lower.includes(local)) return 'Password should not contain the email name';
    if (['password1', 'password123', '12345678a', 'qwerty123', 'welcome123', 'admin1234'].includes(lower)) return 'That password is too easy to guess';
    return null;
}

module.exports = { BCRYPT_ROUNDS, isValidEmail, validatePassword };
