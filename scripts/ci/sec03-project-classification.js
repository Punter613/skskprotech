'use strict';

function classifyProject(url) {
  switch (url) {
    case 'https://irwhynrausoqjokyaxbf.supabase.co':
    case 'https://irwhynrausoqjokyaxbf.supabase.co/':
      return 'production';
    case 'https://bzgdovasolhoslruyfev.supabase.co':
    case 'https://bzgdovasolhoslruyfev.supabase.co/':
      return 'test';
    default:
      return 'other';
  }
}

module.exports = { classifyProject };
