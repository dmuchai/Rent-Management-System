import type { VercelRequest, VercelResponse } from '@vercel/node';
import { requireAuth } from '../_lib/auth.js';
import { createDbConnection } from '../_lib/db.js';

export default requireAuth(async (req: VercelRequest, res: VercelResponse, auth) => {
  if (req.method !== 'GET') return res.status(405).json({ message: 'Method not allowed' });
  if (auth.role !== 'landlord' && auth.role !== 'property_manager') {
    return res.status(403).json({ message: 'Access denied' });
  }
  const sql = createDbConnection();
  try {
    const caretakers = await sql`
      SELECT DISTINCT u.id, u.first_name, u.last_name, u.email, u.status, u.created_at
      FROM public.users u
      LEFT JOIN public.caretaker_assignments a
        ON a.caretaker_id = u.id AND a.landlord_id = ${auth.contextOwnerId}
      WHERE u.role = 'caretaker'
        AND (u.created_by = ${auth.contextOwnerId} OR a.id IS NOT NULL)
      ORDER BY u.created_at DESC
    `;
    return res.status(200).json(caretakers.map((row) => ({
      id: row.id,
      firstName: row.first_name,
      lastName: row.last_name,
      email: row.email,
      status: row.status,
    })));
  } catch (error) {
    console.error('Caretaker list failed', error instanceof Error ? error.message : String(error));
    return res.status(500).json({ message: 'Failed to fetch caretakers' });
  } finally {
    await sql.end();
  }
});
