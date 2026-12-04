const mongoose = require('mongoose');

const AccountRequestSchema = new mongoose.Schema({
  user: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },
  requestType: {
    type: String,
    enum: ['plan', 'topup'],
    required: true
  },
  plan: {
    type: String,
    default: null
  },
  amount: {
    type: Number,
    required: true,
    min: 0.01
  },
  paymentMethod: {
    type: String,
    enum: [
      'Bitcoin (BTC)',
      'Ethereum (ETH)',
      'Solana (SOL)',
      'Pump.fun (SOL)',
      'USDT (ERC20)',
      'USDT (TRC20)',
      'TRON (TRX)',
      'USDT (BEP20)'
    ],
    required: true
  },
  status: {
    type: String,
    enum: ['pending', 'approved', 'declined'],
    default: 'pending',
    index: true
  },
  reviewedAt: {
    type: Date,
    default: null
  },
  reviewedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  }
}, { timestamps: true });

module.exports = mongoose.model('AccountRequest', AccountRequestSchema);
