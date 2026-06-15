const path = require('path');
const multer = require('multer');
const { nanoid } = require('nanoid');
const ClientError = require('../exceptions/ClientError');

const storage = multer.diskStorage({
  destination: 'uploads',
  filename: (req, file, cb) => {
    cb(null, `${Date.now()}-${nanoid(8)}${path.extname(file.originalname)}`);
  }
});

const fileFilter = (req, file, cb) => {
  if (file.mimetype !== 'application/pdf') {
    return cb(new ClientError('File is required. Only PDF files are allowed', 400), false);
  }
  cb(null, true);
};

module.exports = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB limit
  fileFilter
});

