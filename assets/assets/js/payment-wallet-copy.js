async function copyPaymentWalletAddress(address) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(address);
      return;
    } catch (error) {
      if (typeof document.execCommand !== 'function') {
        throw error;
      }
    }
  }

  const field = document.createElement('textarea');
  field.value = address;
  field.setAttribute('readonly', '');
  field.style.position = 'fixed';
  field.style.opacity = '0';
  document.body.appendChild(field);
  let copied = false;
  try {
    field.select();
    copied = typeof document.execCommand === 'function' && document.execCommand('copy');
  } finally {
    field.remove();
  }
  if (!copied) {
    throw new Error('The browser did not allow copying to the clipboard.');
  }
}

document.addEventListener('click', async event => {
  const button = event.target instanceof Element
    ? event.target.closest('[data-copy-wallet-address]')
    : null;
  if (!button) {
    return;
  }

  const container = button.closest('.payment-wallet-copy');
  const addressField = container && container.querySelector('[data-wallet-address]');
  const status = container && container.nextElementSibling;
  if (!addressField || !status) {
    console.error('Payment wallet copy control is missing its address or status element.');
    return;
  }

  button.disabled = true;
  status.textContent = '';
  try {
    await copyPaymentWalletAddress(addressField.value);
    status.textContent = 'Wallet address copied.';
  } catch (error) {
    status.textContent = 'Could not copy the address. Select it and copy manually.';
    console.error('Failed to copy the payment wallet address.', error);
  } finally {
    button.disabled = false;
  }
});
