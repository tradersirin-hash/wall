// The statement a person acknowledges when they are brought over a wall (after MAR
// Article 18(2)). Its SHA-256 goes into the ledger, so the exact words are provable.

export function acknowledgementStatement(subject) {
  return (
    `I acknowledge that I have been given access to inside information: ${subject}. ` +
    'I understand the legal and regulatory duties this entails, including not dealing on it and not disclosing it ' +
    'except as my work requires, and I am aware of the sanctions for insider dealing and unlawful disclosure of inside information.'
  );
}
