const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const mongoose = require('mongoose');
const { ensureAuthenticated, ensureAdmin, forwardAuthenticated } = require('../config/auth');
const User = require('../models/User');
const AccountRequest = require('../models/AccountRequest');
const Withdrawal = require('../models/Withdrawal');
const Contact = require('../models/Contact');
const { isValidWithdrawalWallet } = require('../wallet-validation');
const geoip = require('geoip-lite');
const { getCountries, getCountryCallingCode } = require('libphonenumber-js');

const planTiers = {
  'Starter Horizon': { min: 70, max: 999 },
  'Growth Horizon': { min: 1000, max: 4999 },
  'Advanced Horizon': { min: 5000, max: 19999 },
  'Executive Horizon': { min: 20000, max: 49999 },
  'Quantis Apex': { min: 50000, max: Infinity },
  'VIP Monthly': { min: 149.99, max: 149.99 },
  'VIP Yearly': { min: 989.99, max: 989.99 },
  'VIP Lifetime': { min: 1589.99, max: 1589.99 }
};

const supportedPaymentMethods = [
  'Bitcoin (BTC)',
  'Ethereum (ETH)',
  'Solana (SOL)',
  'Pump.fun (SOL)',
  'USDT (ERC20)',
  'USDT (TRC20)',
  'TRON (TRX)',
  'USDT (BEP20)'
];

function normalizeRequestAmount(value) {
  const amount = String(value || '').trim();
  if (!/^\d{1,12}(?:\.\d{1,2})?$/.test(amount)) {
    return null;
  }
  const [whole, fraction = ''] = amount.split('.');
  return `${whole}.${fraction.padEnd(2, '0')}`;
}

function ensureMember(req, res, next) {
  if (req.user && req.user.accountType !== 'admin') {
    return next();
  }
  return res.status(403).send('Forbidden');
}

function renderPaymentPage(view, paymentMethod) {
  return (req, res) => {
    if (req.session.accountRequestDraft) {
      req.session.accountRequestDraft.paymentMethod = paymentMethod;
    }
    return res.render(view, {
      user: req.user,
      accountRequestDraft: req.session.accountRequestDraft || null,
      paymentMethod
    });
  };
}

function formatCurrencyAmount(value) {
  const amount = value == null ? '0' : value.toString();
  const [whole, fraction = ''] = amount.split('.');
  const isNegative = whole.startsWith('-');
  const digits = isNegative ? whole.slice(1) : whole;

  if (!/^\d+$/.test(digits) || !/^\d*$/.test(fraction)) {
    throw new Error('Platform balance aggregation returned an invalid currency value.');
  }

  const groupedWhole = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const formattedFraction = fraction.padEnd(2, '0').slice(0, 2);
  return `${isNegative ? '-' : ''}$${groupedWhole}.${formattedFraction}`;
}

const adminPages = {
  overview: {
    title: 'Admin Dashboard',
    description: 'Account overview and pending work.'
  },
  members: {
    title: 'Member Accounts',
    description: 'Review member dashboard details and update account information.'
  },
  'account-requests': {
    title: 'Plan & Top-up Requests',
    description: 'Review member-submitted plan and top-up requests.'
  },
  withdrawals: {
    title: 'Withdrawal Requests',
    description: 'Review withdrawal requests and record decisions.'
  },
  contacts: {
    title: 'Contact Submissions',
    description: 'Review messages submitted through the contact form.'
  }
};

async function renderAdminPage(req, res, next, page) {
  try {
    const [totalAccounts, adminAccounts, memberAccounts, pendingWithdrawalCount, pendingAccountRequestCount, platformBalanceResults] =
      await Promise.all([
        User.countDocuments().exec(),
        User.countDocuments({ accountType: 'admin' }).exec(),
        User.countDocuments({
          $or: [{ accountType: 'user' }, { accountType: { $exists: false } }]
        }).exec(),
        Withdrawal.countDocuments({ status: 'pending' }).exec(),
        AccountRequest.countDocuments({ status: 'pending' }).exec(),
        page === 'overview'
          ? User.aggregate([
              {
                $match: {
                  $or: [{ accountType: 'user' }, { accountType: { $exists: false } }]
                }
              },
              {
                $project: {
                  depositAmount: { $toDecimal: { $ifNull: ['$totaldeposit', '0'] } },
                  earningsAmount: { $toDecimal: { $ifNull: ['$totalearnings', '0'] } },
                  withdrawalsAmount: { $toDecimal: { $ifNull: ['$withdrawals', '0'] } }
                }
              },
              {
                $group: {
                  _id: null,
                  totalDeposits: { $sum: '$depositAmount' },
                  totalEarnings: { $sum: '$earningsAmount' },
                  totalWithdrawals: { $sum: '$withdrawalsAmount' }
                }
              }
            ]).exec()
          : Promise.resolve([])
      ]);
    const platformBalance = platformBalanceResults[0] || {};

    const [memberAccountsList, contacts, withdrawals, accountRequests] = await Promise.all([
      page === 'members'
        ? User.find({
            $or: [{ accountType: 'user' }, { accountType: { $exists: false } }]
          })
              .select('first_name last_name email totaldeposit totalearnings withdrawals plantype date referralCode referralCredits')
            .sort({ date: -1 })
            .exec()
        : Promise.resolve([]),
      page === 'contacts'
        ? Contact.find().sort({ createdAt: -1 }).limit(100).exec()
        : Promise.resolve([]),
      page === 'withdrawals'
        ? Withdrawal.find()
            .populate('user', 'first_name last_name email')
            .sort({ createdAt: -1 })
            .exec()
        : Promise.resolve([]),
      page === 'account-requests'
        ? AccountRequest.find()
            .populate('user', 'first_name last_name email')
            .sort({ createdAt: -1 })
            .exec()
        : Promise.resolve([])
    ]);

    const referralMetrics = page === 'members' && memberAccountsList.length
      ? await User.aggregate([
          {
            $match: {
              referredBy: { $in: memberAccountsList.map(member => member._id) }
            }
          },
          {
            $group: {
              _id: '$referredBy',
              referralCount: { $sum: 1 },
              completedMilestoneCount: {
                $sum: {
                  $cond: [{ $eq: ['$referralMilestoneRewarded', true] }, 1, 0]
                }
              }
            }
          }
        ]).exec()
      : [];
    const referralMetricsByMember = new Map(
      referralMetrics.map(metrics => [String(metrics._id), metrics])
    );
    const membersWithReferralMetrics = memberAccountsList.map(member => {
      const metrics = referralMetricsByMember.get(String(member._id));
      return {
        ...member.toObject(),
        referralCount: metrics ? metrics.referralCount : 0,
        completedMilestoneCount: metrics ? metrics.completedMilestoneCount : 0
      };
    });

    return res.render('admin', {
      layout: false,
      user: req.user,
      page,
      pageTitle: adminPages[page].title,
      pageDescription: adminPages[page].description,
      totalAccounts,
      adminAccounts,
      memberAccounts,
      pendingWithdrawalCount,
      pendingAccountRequestCount,
      platformTotals: {
        deposits: formatCurrencyAmount(platformBalance.totalDeposits),
        earnings: formatCurrencyAmount(platformBalance.totalEarnings),
        withdrawals: formatCurrencyAmount(platformBalance.totalWithdrawals)
      },
      memberAccountsList: membersWithReferralMetrics,
      contacts,
      withdrawals,
      accountRequests
    });
  } catch (error) {
    return next(error);
  }
}

const phoneCountries = getCountries()
  .map(country => ({
    country,
    flag: country.replace(/[A-Z]/g, letter =>
      String.fromCodePoint(letter.charCodeAt(0) + 127397)
    ),
    callingCode: getCountryCallingCode(country)
  }))
  .sort((a, b) => a.country.localeCompare(b.country));

// Welcome Page
router.get('/', forwardAuthenticated, (req, res) => res.render('welcome'));

// Contact
router.get('/contact', (req, res) => {
  const ipLocation = req.ip ? geoip.lookup(req.ip) : null;
  const detectedCountry = phoneCountries.some(({ country }) => country === ipLocation?.country)
    ? ipLocation.country
    : '';

  res.render('contact', { phoneCountries, detectedCountry });
});

router.post('/contact', async (req, res, next) => {
  try {
    const name = String(req.body.name || '').trim();
    const email = String(req.body.email || '').trim();
    const rawPhone = String(req.body.phone || '').trim();
    const callingCode = String(req.body.callingCode || '').trim();
    const message = String(req.body.textarea || '').trim();

    if (!name || !email || !message) {
      req.flash('error_msg', 'Please provide your name, email, and message.');
      return res.redirect('/contact#form03-l');
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      req.flash('error_msg', 'Please provide a valid email address.');
      return res.redirect('/contact#form03-l');
    }

    const validCallingCode = phoneCountries.some(({ callingCode: code }) => `+${code}` === callingCode);
    if (rawPhone && (!validCallingCode || rawPhone.length > 40)) {
      req.flash('error_msg', 'Please select a country code and enter a valid phone number.');
      return res.redirect('/contact#form03-l');
    }

    const phone = rawPhone ? `${callingCode} ${rawPhone}` : '';
    await Contact.create({ name, email, phone, message });
    req.flash('success_msg', 'Thanks for contacting us. We will get back to you soon.');
    return res.redirect('/contact#form03-l');
  } catch (error) {
    next(error);
  }
});




// About Us
router.get('/about', forwardAuthenticated, (req, res) => res.render('about'));



// Analysis 
router.get('/services', forwardAuthenticated, (req, res) => res.render('services'));
// Signals 
router.get('/investing', forwardAuthenticated, (req, res) => res.render('investing'));


// TERMS
router.get('/term-and-condition', forwardAuthenticated, (req, res) => res.render('terms'));

//PRIVACY POLICY
router.get('/privacy-policy', forwardAuthenticated, (req, res) => res.render('privacy'));

//REFUND POLICY
router.get('/refund-policy', forwardAuthenticated, (req, res) => res.render('refund'));


// Dashboard
router.get('/dashboard', ensureAuthenticated, (req, res) =>
  res.render('dashboard', {
    user: req.user
  })
);
router.get('/admin', ensureAuthenticated, ensureAdmin, (req, res, next) =>
  renderAdminPage(req, res, next, 'overview')
);
router.get('/admin/:page', ensureAuthenticated, ensureAdmin, (req, res, next) => {
  const page = String(req.params.page || '');
  if (!Object.prototype.hasOwnProperty.call(adminPages, page)) {
    return res.status(404).send('Admin page not found.');
  }
  return renderAdminPage(req, res, next, page);
});
router.post('/admin/account-requests/:requestId/status', ensureAuthenticated, ensureAdmin, async (req, res, next) => {
  try {
    const requestId = String(req.params.requestId || '');
    const status = String(req.body.status || '');
    if (!/^[a-f\d]{24}$/i.test(requestId)) {
      req.flash('error_msg', 'Account request not found.');
      return res.redirect('/admin/account-requests');
    }
    if (!['approved', 'declined'].includes(status)) {
      req.flash('error_msg', 'Choose approve or decline for the account request.');
      return res.redirect('/admin/account-requests');
    }

    let session;
    let reviewedRequest;
    try {
      session = await mongoose.startSession();
      await session.withTransaction(async () => {
        reviewedRequest = await AccountRequest.findOneAndUpdate(
          { _id: requestId, status: 'pending' },
          {
            $set: {
              status,
              reviewedAt: new Date(),
              reviewedBy: req.user._id
            }
          },
          { new: true, runValidators: true, session }
        ).exec();

        if (!reviewedRequest || status === 'declined') {
          return;
        }

        const member = await User.findById(reviewedRequest.user).session(session).exec();
        if (!member) {
          throw new Error('Cannot approve an account request for a missing member.');
        }

        const currentDeposit = Number(member.totaldeposit || '0');
        const updatedDeposit = currentDeposit + reviewedRequest.amount;
        if (!Number.isFinite(currentDeposit) || currentDeposit < 0 || !Number.isFinite(updatedDeposit)) {
          throw new Error('Cannot approve an account request because the member deposit total is invalid.');
        }

        member.totaldeposit = updatedDeposit.toFixed(2);
        if (reviewedRequest.requestType === 'plan') {
          if (!reviewedRequest.plan) {
            throw new Error('Cannot approve a plan request without a selected plan.');
          }
          member.plantype = reviewedRequest.plan;
        }
        if (member.referredBy && !member.referralMilestoneRewarded) {
          const rewardResult = await User.updateOne(
            { _id: member.referredBy },
            { $inc: { referralCredits: 100 } },
            { session }
          ).exec();
          if (rewardResult.n !== 1) {
            throw new Error('Cannot credit the referring account for the approved request.');
          }
          member.referralMilestoneRewarded = true;
        }
        await member.save({ session });
      });
    } finally {
      if (session) {
        await session.endSession();
      }
    }

    if (!reviewedRequest) {
      req.flash('error_msg', 'Account request not found or already reviewed.');
      return res.redirect('/admin/account-requests');
    }

    const message = status === 'approved'
      ? reviewedRequest.requestType === 'plan'
        ? `${reviewedRequest.plan} approved; $${reviewedRequest.amount.toFixed(2)} added to total deposits and the plan is now active.`
        : `Top-up approved; $${reviewedRequest.amount.toFixed(2)} added to total deposits.`
      : 'Account request declined; the member account was not changed.';
    req.flash('success_msg', message);
    return res.redirect('/admin/account-requests');
  } catch (error) {
    next(error);
  }
});
router.post('/admin/users/:userId', ensureAuthenticated, ensureAdmin, async (req, res, next) => {
  try {
    const userId = String(req.params.userId || '');
    if (!/^[a-f\d]{24}$/i.test(userId)) {
      req.flash('error_msg', 'Member account not found.');
      return res.redirect('/admin/members');
    }

    const firstName = String(req.body.first_name || '').trim();
    const lastName = String(req.body.last_name || '').trim();
    const email = String(req.body.email || '').trim();
    const plantype = String(req.body.plantype || '').trim();
    const moneyInputs = {
      totaldeposit: String(req.body.totaldeposit || '').trim(),
      totalearnings: String(req.body.totalearnings || '').trim(),
      withdrawals: String(req.body.withdrawals || '').trim()
    };

    if (
      !firstName ||
      firstName.length > 100 ||
      !lastName ||
      lastName.length > 100 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      email.length > 254 ||
      !plantype ||
      plantype.length > 80 ||
      Object.values(moneyInputs).some(value => !/^\d{1,12}(?:\.\d{1,2})?$/.test(value))
    ) {
      req.flash('error_msg', 'Enter valid member details and non-negative amounts with up to two decimal places.');
      return res.redirect('/admin/members');
    }

    const member = await User.findOne({
      _id: userId,
      $or: [{ accountType: 'user' }, { accountType: { $exists: false } }]
    }).exec();

    if (!member) {
      req.flash('error_msg', 'Member account not found.');
      return res.redirect('/admin/members');
    }

    const escapedEmail = email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const existingEmail = await User.findOne({
      email: { $regex: `^${escapedEmail}$`, $options: 'i' },
      _id: { $ne: member._id }
    }).select('_id').exec();

    if (existingEmail) {
      req.flash('error_msg', 'Another account already uses that email address.');
      return res.redirect('/admin/members');
    }

    member.first_name = firstName;
    member.last_name = lastName;
    member.email = email;
    member.plantype = plantype;
    Object.keys(moneyInputs).forEach(field => {
      const [whole, fraction = ''] = moneyInputs[field].split('.');
      member[field] = `${whole}.${fraction.padEnd(2, '0')}`;
    });

    await member.save();
    req.flash('success_msg', 'Member details updated.');
    return res.redirect('/admin/members');
  } catch (error) {
    next(error);
  }
});
router.get('/profile', ensureAuthenticated, async (req, res, next) => {
  try {
    if (!req.user.referralCode) {
      req.user.referralCode = crypto.randomBytes(12).toString('hex');
      await req.user.save();
    }
    const appUrl = String(process.env.APP_URL || 'https://quantishorizon.com').replace(/\/+$/, '');
    return res.render('profile', {
      user: req.user,
      referralUrl: `${appUrl}/users/register?ref=${encodeURIComponent(req.user.referralCode)}`
    });
  } catch (error) {
    return next(error);
  }
});
router.get('/invest', ensureAuthenticated, (req, res) =>
  res.render('invest', {
    user: req.user
  })
);
router.post('/investment-request', ensureAuthenticated, ensureMember, (req, res) => {
  const plan = String(req.body.plan || '').trim();
  const amount = normalizeRequestAmount(req.body.amount);
  const tier = Object.prototype.hasOwnProperty.call(planTiers, plan) ? planTiers[plan] : null;

  if (!tier || !amount || Number(amount) < tier.min || Number(amount) > tier.max) {
    req.flash('error_msg', 'Choose a plan and enter an amount within its listed price or range.');
    return res.redirect('/invest#investment-plans');
  }

  req.session.accountRequestDraft = {
    requestType: 'plan',
    plan,
    amount
  };
  return res.redirect('/select-coin-19843667164');
});
router.get('/deposit-funds', ensureAuthenticated, (req, res) =>
  res.render('deposits', {
    user: req.user
  })
);
router.post('/deposit-request', ensureAuthenticated, ensureMember, (req, res) => {
  const amount = normalizeRequestAmount(req.body.amount);
  if (!amount || Number(amount) <= 0) {
    req.flash('error_msg', 'Enter a valid top-up amount greater than zero.');
    return res.redirect('/deposit-funds');
  }

  req.session.accountRequestDraft = {
    requestType: 'topup',
    plan: null,
    amount
  };
  return res.redirect('/select-coin-19843667164');
});


router.get('/withdrawal', ensureAuthenticated, (req, res) =>
  res.render('withdrawal', {
    user: req.user
  })
);
router.post('/validate-withdrawal-wallet', ensureAuthenticated, ensureMember, (req, res) => {
  const method = String(req.body.method || '').trim();
  const walletAddress = String(req.body.walletAddress || '').trim();
  return res.json({ valid: isValidWithdrawalWallet(method, walletAddress) });
});
router.post('/withdrawal', ensureAuthenticated, async (req, res, next) => {
  try {
    const amountInput = String(req.body.amount || '').trim();
    const method = String(req.body.method || '').trim();
    const walletAddress = String(req.body.walletAddress || '').trim();
    const amount = Number(amountInput);
    const allowedMethods = ['Bitcoin (BTC)', 'Ethereum (ETH)', 'USDT (TRC20)'];

    if (!/^\d+(?:\.\d{1,2})?$/.test(amountInput) || !Number.isFinite(amount) || amount <= 0) {
      req.flash('error_msg', 'Enter a valid withdrawal amount greater than zero.');
      return res.redirect('/withdrawal');
    }
    if (!allowedMethods.includes(method)) {
      req.flash('error_msg', 'Select a supported withdrawal method.');
      return res.redirect('/withdrawal');
    }
    if (!isValidWithdrawalWallet(method, walletAddress)) {
      req.flash('error_msg', 'Enter a valid wallet address for the selected network.');
      return res.redirect('/withdrawal');
    }
    if (req.body.terms !== 'on') {
      req.flash('error_msg', 'You must agree to the terms before submitting a withdrawal.');
      return res.redirect('/withdrawal');
    }

    await Withdrawal.create({
      user: req.user._id,
      amount,
      method,
      walletAddress
    });

    req.flash('success_msg', 'Your withdrawal request has been submitted.');
    return res.redirect('/withdrawal');
  } catch (error) {
    next(error);
  }
});
router.get('/view-withdrawal', ensureAuthenticated, async (req, res, next) => {
  try {
    const withdrawals = await Withdrawal.find({ user: req.user._id })
      .sort({ createdAt: -1 })
      .exec();
    return res.render('history', {
      user: req.user,
      withdrawals
    });
  } catch (error) {
    next(error);
  }
});
router.post('/admin/withdrawals/:withdrawalId/status', ensureAuthenticated, ensureAdmin, async (req, res, next) => {
  try {
    const status = String(req.body.status || '');
    if (!['approved', 'declined'].includes(status)) {
      req.flash('error_msg', 'Choose approve or decline for the withdrawal request.');
      return res.redirect('/admin/withdrawals');
    }

    const withdrawal = await Withdrawal.findOneAndUpdate(
      { _id: req.params.withdrawalId, status: 'pending' },
      {
        $set: {
          status,
          reviewedAt: new Date(),
          reviewedBy: req.user._id
        }
      },
      { new: true, runValidators: true }
    ).exec();

    if (!withdrawal) {
      req.flash('error_msg', 'Withdrawal request not found or already reviewed.');
      return res.redirect('/admin/withdrawals');
    }

    req.flash('success_msg', `Withdrawal request ${status}.`);
    return res.redirect('/admin/withdrawals');
  } catch (error) {
    next(error);
  }
});
router.get('/buy-premium', ensureAuthenticated, (req, res) =>
  res.render('premium', {
    user: req.user
  })
);
router.get('/withdrawal-success', ensureAuthenticated, (req, res) =>
  res.render('success', {
    user: req.user
  })
);
router.get('/help-desk', ensureAuthenticated, (req, res) =>
  res.render('help', {
    user: req.user
  })
);

router.post('/deposit-success', ensureAuthenticated, ensureMember, async (req, res, next) => {
  try {
    const draft = req.session.accountRequestDraft;
    const amount = draft ? normalizeRequestAmount(draft.amount) : null;
    const isPlanRequest = draft && draft.requestType === 'plan';
    const tier = isPlanRequest && Object.prototype.hasOwnProperty.call(planTiers, draft.plan)
      ? planTiers[draft.plan]
      : null;

    if (
      !draft ||
      !['plan', 'topup'].includes(draft.requestType) ||
      !amount ||
      Number(amount) <= 0 ||
      !supportedPaymentMethods.includes(draft.paymentMethod) ||
      (isPlanRequest && (!tier || Number(amount) < tier.min || Number(amount) > tier.max))
    ) {
      req.flash('error_msg', 'Start a valid plan or top-up request before confirming payment.');
      return res.redirect(draft && draft.requestType === 'plan' ? '/invest#investment-plans' : '/deposit-funds');
    }

    await AccountRequest.create({
      user: req.user._id,
      requestType: draft.requestType,
      plan: isPlanRequest ? draft.plan : null,
      amount: Number(amount),
      paymentMethod: draft.paymentMethod
    });

    delete req.session.accountRequestDraft;
    req.flash(
      'account_request_success',
      'Payment confirmation received. Your request is pending admin review. If approved, the amount will be added to your total deposits, and plan requests will activate the selected plan.'
    );
    return res.redirect('/deposit-success');
  } catch (error) {
    next(error);
  }
});
router.get('/deposit-success', ensureAuthenticated, (req, res) => {
  const [requestMessage] = req.flash('account_request_success');
  if (!requestMessage) {
    req.flash('error_msg', 'No recent payment confirmation was found.');
    return res.redirect('/deposit-funds');
  }
  return res.render('deposit', {
    user: req.user,
    requestMessage
  });
});
router.get('/bloop', ensureAuthenticated, (req, res) =>
  res.render('complete', {
    user: req.user
  })
);
router.get('/select-coin-19843667164', ensureAuthenticated, (req, res) =>
  res.render('coin', {
    user: req.user,
    accountRequestDraft: req.session.accountRequestDraft || null
  })
);
router.get('/bit-pay', ensureAuthenticated, renderPaymentPage('bitpay', 'Bitcoin (BTC)'));
router.get('/ether-pay', ensureAuthenticated, renderPaymentPage('etherpay', 'Ethereum (ETH)'));
router.get('/tron-pay', ensureAuthenticated, renderPaymentPage('tronpay', 'USDT (TRC20)'));
router.get('/trx-pay', ensureAuthenticated, renderPaymentPage('tronpay', 'TRON (TRX)'));
router.get('/binance-pay', ensureAuthenticated, renderPaymentPage('binance', 'USDT (BEP20)'));
router.get('/sol-pay', ensureAuthenticated, renderPaymentPage('solpay', 'Solana (SOL)'));
router.get('/pumpfun-pay', ensureAuthenticated, renderPaymentPage('solpay', 'Pump.fun (SOL)'));



router.get('/usdt-pay', ensureAuthenticated, renderPaymentPage('usdt', 'USDT (ERC20)'));






module.exports = router;
