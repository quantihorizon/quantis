module.exports = {
  ensureAuthenticated: function(req, res, next) {
    if (req.isAuthenticated()) {
      return next();
    }
    req.flash('error_msg', 'Please log in to view dashboard');
    res.redirect('/users/login');
  },
  ensureAdmin: function(req, res, next) {
    if (req.user && req.user.accountType === 'admin') {
      return next();
    }
    return res.status(403).send('Forbidden');
  },
  forwardAuthenticated: function(req, res, next) {
    if (!req.isAuthenticated()) {
      return next();
    }
    res.redirect(req.user.accountType === 'admin' ? '/admin' : '/dashboard');
  }
};
