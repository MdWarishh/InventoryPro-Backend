// GST state codes (first two digits of a GSTIN), as used for "Place of Supply"
// on a tax invoice. 25 (Daman & Diu) was merged into 26 in 2020; 28 is the old
// Andhra Pradesh code and is no longer issued.
export const GST_STATES = {
  '01': 'Jammu and Kashmir',
  '02': 'Himachal Pradesh',
  '03': 'Punjab',
  '04': 'Chandigarh',
  '05': 'Uttarakhand',
  '06': 'Haryana',
  '07': 'Delhi',
  '08': 'Rajasthan',
  '09': 'Uttar Pradesh',
  '10': 'Bihar',
  '11': 'Sikkim',
  '12': 'Arunachal Pradesh',
  '13': 'Nagaland',
  '14': 'Manipur',
  '15': 'Mizoram',
  '16': 'Tripura',
  '17': 'Meghalaya',
  '18': 'Assam',
  '19': 'West Bengal',
  '20': 'Jharkhand',
  '21': 'Odisha',
  '22': 'Chhattisgarh',
  '23': 'Madhya Pradesh',
  '24': 'Gujarat',
  '26': 'Dadra and Nagar Haveli and Daman and Diu',
  '27': 'Maharashtra',
  '29': 'Karnataka',
  '30': 'Goa',
  '31': 'Lakshadweep',
  '32': 'Kerala',
  '33': 'Tamil Nadu',
  '34': 'Puducherry',
  '35': 'Andaman and Nicobar Islands',
  '36': 'Telangana',
  '37': 'Andhra Pradesh',
  '38': 'Ladakh',
  '96': 'Other Country',
  '97': 'Other Territory',
}

// Returns { placeOfSupply, placeOfSupplyCode } to save on an invoice.
// undefined → field not sent (keep what is stored); '' / null → clear (the
// invoice then shows the branch default from Invoice Settings).
export const resolvePlaceOfSupply = (code) => {
  if (code === undefined) return undefined
  if (code === null || String(code).trim() === '') return { placeOfSupply: null, placeOfSupplyCode: null }
  const c = String(code).trim().padStart(2, '0')
  if (!GST_STATES[c]) throw { statusCode: 400, message: `Place of supply code "${code}" is not a valid GST state code.` }
  return { placeOfSupply: GST_STATES[c], placeOfSupplyCode: c }
}
