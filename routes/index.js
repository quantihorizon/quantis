const express = require('express');
const router = express.Router();
const { ensureAuthenticated, ensureAdmin, forwardAuthenticated } = require('../config/auth');
const User = require('../models/User');
const Withdrawal = require('../models/Withdrawal');
const Contact = require('../models/Contact');
const geoip = require('geoip-lite');
const { getCountries, getCountryCallingCode } = require('libphonenumber-js');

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
router.get('/admin', ensureAuthenticated, ensureAdmin, async (req, res, next) => {
  try {
    const [totalAccounts, adminAccounts, memberAccounts, contacts, withdrawals] = await Promise.all([
      User.countDocuments().exec(),
      User.countDocuments({ accountType: 'admin' }).exec(),
      User.countDocuments({
        $or: [{ accountType: 'user' }, { accountType: { $exists: false } }]
      }).exec(),
      Contact.find().sort({ createdAt: -1 }).limit(100).exec(),
      Withdrawal.find()
        .populate('user', 'first_name last_name email')
        .sort({ createdAt: -1 })
        .exec()
    ]);

    res.render('admin', {
      layout: false,
      user: req.user,
      totalAccounts,
      adminAccounts,
      memberAccounts,
      contacts,
      withdrawals
    });
  } catch (error) {
    next(error);
  }
});
router.get('/profile', ensureAuthenticated, (req, res) =>
  res.render('profile', {
    user: req.user
  })
);
router.get('/invest', ensureAuthenticated, (req, res) =>
  res.render('invest', {
    user: req.user
  })
);
router.get('/deposit-funds', ensureAuthenticated, (req, res) =>
  res.render('deposits', {
    user: req.user
  })
);


router.get('/withdrawal', ensureAuthenticated, (req, res) =>
  res.render('withdrawal', {
    user: req.user
  })
);
router.post('/withdrawal', ensureAuthenticated, async (req, res, next) => {
  try {
    const amountInput = String(req.body.amount || '').trim();
    const method = String(req.body.method || '').trim();
    const walletAddress = String(req.body.walletAddress || '').trim();
    const amount = Number(amountInput);
    const allowedMethods = ['Bitcoin (BTC)', 'Ethereum (ETH)', 'USDT (TRC20)'];

    if (!/^\d+(?:\.\d{1,2})?$/.test(amountInput) || !Number.isFinite(amount) || amount < 50) {
      req.flash('error_msg', 'Enter a valid withdrawal amount of at least $50.');
      return res.redirect('/withdrawal');
    }
    if (!allowedMethods.includes(method)) {
      req.flash('error_msg', 'Select a supported withdrawal method.');
      return res.redirect('/withdrawal');
    }
    if (!walletAddress || walletAddress.length > 200) {
      req.flash('error_msg', 'Enter a valid wallet address (maximum 200 characters).');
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

    req.flash('success_msg', 'Your withdrawal request has been submitted for review.');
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
      return res.redirect('/admin#withdrawals');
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
      return res.redirect('/admin#withdrawals');
    }

    req.flash('success_msg', `Withdrawal request ${status}.`);
    return res.redirect('/admin#withdrawals');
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

router.get('/deposit-success', ensureAuthenticated, (req, res) =>
  res.render('deposit', {
    user: req.user
  })
);
router.get('/bloop', ensureAuthenticated, (req, res) =>
  res.render('complete', {
    user: req.user
  })
);
router.get('/select-coin-19843667164', ensureAuthenticated, (req, res) =>
  res.render('coin', {
    user: req.user
  })
);
router.get('/bit-pay', ensureAuthenticated, (req, res) =>
  res.render('bitpay', {
    user: req.user
  })
);
router.get('/ether-pay', ensureAuthenticated, (req, res) =>
  res.render('etherpay', {
    user: req.user
  })
);

router.get('/tron-pay', ensureAuthenticated, (req, res) =>
  res.render('tronpay', {
    user: req.user
  })
);

router.get('/binance-pay', ensureAuthenticated, (req, res) =>
  res.render('binance', {
    user: req.user
  })
);

router.get('/sol-pay', ensureAuthenticated, (req, res) =>
  res.render('solpay', {
    user: req.user
  })
);



router.get('/usdt-pay', ensureAuthenticated, (req, res) =>
  res.render('usdt', {
    user: req.user
  })
);






module.exports = router;
