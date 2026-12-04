const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const passport = require('passport');
const nodemailer = require('nodemailer');
// Load User model
const User = require('../models/User');
const { forwardAuthenticated } = require('../config/auth');

const referralCodePattern = /^[a-f\d]{24}$/;

// Login Page
router.get('/login', forwardAuthenticated, (req, res) => res.render('login'));

// Register Page
router.get('/register', forwardAuthenticated, (req, res) => {
  const referralCode = String(req.query.ref || '').trim().toLowerCase();
  return res.render('register', { referralCode });
});
// Register
router.post('/register', forwardAuthenticated, async (req, res, next) => {
  const first_name = String(req.body.first_name || '').trim();
  const last_name = String(req.body.last_name || '').trim();
  const email = String(req.body.email || '').trim();
  const password = String(req.body.password || '');
  const password2 = String(req.body.password2 || '');
  const referralCode = String(req.body.referralCode || '').trim().toLowerCase();
  const errors = [];
  const renderRegistration = () => res.render('register', {
    errors,
    first_name,
    last_name,
    email,
    referralCode
  });

  if (!first_name || !last_name || !email || !password || !password2) {
    errors.push({ msg: 'Please enter all fields' });
  }
  if (password !== password2) {
    errors.push({ msg: 'Passwords do not match' });
  }
  if (password.length < 6) {
    errors.push({ msg: 'Password must be at least 6 characters' });
  }
  if (referralCode && !referralCodePattern.test(referralCode)) {
    errors.push({ msg: 'The referral link is invalid' });
  }
  if (errors.length) {
    return renderRegistration();
  }

  let session;
  try {
    const existingUser = await User.findOne({ email }).select('_id').exec();
    if (existingUser) {
      errors.push({ msg: 'Email already exists' });
      return renderRegistration();
    }

    let referrer = null;
    if (referralCode) {
      referrer = await User.findOne({
        referralCode,
        $or: [{ accountType: 'user' }, { accountType: { $exists: false } }]
      }).select('_id').exec();
      if (!referrer) {
        errors.push({ msg: 'The referral link is invalid' });
        return renderRegistration();
      }
    }

    const newUser = new User({
      first_name,
      last_name,
      email,
      password: await bcrypt.hash(password, 10),
      referredBy: referrer ? referrer._id : null,
      referralCode: crypto.randomBytes(12).toString('hex')
    });

    session = await mongoose.startSession();
    await session.withTransaction(async () => {
      await newUser.save({ session });
      if (referrer) {
        const result = await User.updateOne(
          { _id: referrer._id },
          { $inc: { referralCredits: 10 } },
          { session }
        ).exec();
        if (result.n !== 1) {
          throw new Error('Could not credit the referring account.');
        }
      }
    });

    req.flash('success_msg', 'You are now registered and can log in');

    const transporter = nodemailer.createTransport({
      host: '',
      port: 465,
      secure: true,
      auth: {
        user: '',
        pass: ''
      },
      tls: {
        rejectUnauthorized: false
      }
    });
    const mailOptions = {
      from: '"Quantis Horizon" <info@quantishorizon.com>',
      to: email,
      subject: 'Welcome to Quantis Horizon',
      text: 'Your account has been created. You can now sign in to Quantis Horizon.',
      html: ''
    };
    transporter.sendMail(mailOptions, error => {
      if (error) {
        console.log(error);
      }
    });
    return res.redirect('/users/login');
  } catch (error) {
    if (error.code === 11000 && error.keyPattern && error.keyPattern.email) {
      errors.push({ msg: 'Email already exists' });
      return renderRegistration();
    }
    return next(error);
  } finally {
    if (session) {
      await session.endSession();
    }
  }
});

// Login
router.post(
  '/login',
  passport.authenticate('local', {
    failureRedirect: '/users/login',
    failureFlash: true
  }),
  (req, res) => {
    res.redirect(req.user.accountType === 'admin' ? '/admin' : '/dashboard');
  }
);

// Logout
router.get('/logout', (req, res) => {
  req.logout();
  req.flash('success_msg', 'You are logged out');
  res.redirect('/users/login');
});

module.exports = router;
