#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { db } = require(path.join(__dirname, '..', 'src', 'db.js'));
const { formatOwnerInwardCompletedWhatsAppAlert } = require(path.join(__dirname, '..', 'src', 'invoices.js'));

async function main() {
  const billNo = process.argv[2] || 'DEMO/90600';
  const serialNo = process.argv[3] || '50034';
  const inwardNo = process.argv[4] || '53017';

  const inv = db.prepare('SELECT * FROM purchase_invoices WHERE bill_no = ? LIMIT 1').get(billNo);
  if (!inv) {
    console.error(`Invoice ${billNo} not found`);
    process.exit(1);
  }

  const result = {
    serial_no: serialNo,
    inward_no: inwardNo,
    update_inward_done_clicked: true,
  };

  const msg = formatOwnerInwardCompletedWhatsAppAlert(inv, result);
  
  console.log('--- WhatsApp Message Format Preview ---');
  console.log(msg);
  console.log('--- End of Message ---');
  console.log('');
  console.log(JSON.stringify({ 
    ok: true, 
    invoice: inv.bill_no, 
    serial: result.serial_no, 
    inward: result.inward_no,
    message_length: msg.length 
  }, null, 2));
}

main().catch((err) => {
  console.error('Error:', err);
  process.exit(1);
});
