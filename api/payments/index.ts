// GET/POST/DELETE /api/payments - Manage payments
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { requireAuth } from '../_lib/auth.js';
import { createDbConnection } from '../_lib/db.js';
import {
  createPaymentRecord,
  InvoicePaymentError,
  invoicePaymentHttpStatus,
} from '../_lib/invoicePayments.js';
import { z } from 'zod';

export default requireAuth(async (req: VercelRequest, res: VercelResponse, auth) => {
  const sql = createDbConnection();

  try {
    if (req.method === 'GET') {
      // Parse pagination parameters
      const limit = Math.min(parseInt(req.query.limit as string) || 50, 100);
      const status = req.query.status as string | undefined;
      const leaseId = req.query.leaseId as string | undefined;
      const tenantId = req.query.tenantId as string | undefined;

      // Get payments based on role
      let payments;
      if (auth.role === 'tenant') {
        // For tenants, get their own payments
        payments = await sql`
          SELECT 
            pm.*,
            i.reference_code as invoice_reference,
            t.id as tenant_id, t.first_name, t.last_name, t.email as tenant_email,
            u.id as unit_id, u.unit_number,
            p.id as property_id, p.name as property_name
          FROM public.payments pm
          INNER JOIN public.leases l ON pm.lease_id = l.id
          LEFT JOIN public.invoices i ON pm.invoice_id = i.id
          INNER JOIN public.tenants t ON l.tenant_id = t.id
          INNER JOIN public.units u ON l.unit_id = u.id
          INNER JOIN public.properties p ON u.property_id = p.id
          WHERE t.user_id = ${auth.userId}
          ${status ? sql`AND pm.status = ${status}` : sql``}
          ${leaseId ? sql`AND pm.lease_id = ${leaseId}` : sql``}
          ORDER BY pm.created_at DESC
          LIMIT ${limit}
        `;
      } else {
        // For landlords, get payments for their properties
        payments = await sql`
          SELECT 
            pm.*,
            i.reference_code as invoice_reference,
            t.id as tenant_id, t.first_name, t.last_name, t.email as tenant_email,
            u.id as unit_id, u.unit_number,
            p.id as property_id, p.name as property_name
          FROM public.payments pm
          INNER JOIN public.leases l ON pm.lease_id = l.id
          LEFT JOIN public.invoices i ON pm.invoice_id = i.id
          INNER JOIN public.tenants t ON l.tenant_id = t.id
          INNER JOIN public.units u ON l.unit_id = u.id
          INNER JOIN public.properties p ON u.property_id = p.id
          WHERE p.owner_id = ${auth.role === 'property_manager' ? auth.contextOwnerId : auth.userId}
          ${status ? sql`AND pm.status = ${status}` : sql``}
          ${leaseId ? sql`AND pm.lease_id = ${leaseId}` : sql``}
          ${tenantId ? sql`AND l.tenant_id = ${tenantId}` : sql``}
          ORDER BY pm.created_at DESC
          LIMIT ${limit}
        `;
      }

      // Format the response
      const formattedPayments = payments.map((payment: any) => ({
        id: payment.id,
        leaseId: payment.lease_id,
        invoiceId: payment.invoice_id,
        invoiceReference: payment.invoice_reference,
        amount: payment.amount,
        dueDate: payment.due_date,
        paidDate: payment.paid_date,
        paymentMethod: payment.payment_method,
        paymentSource: payment.payment_source,
        paymentType: payment.payment_type,
        status: payment.status,
        description: payment.description,
        pesapalOrderTrackingId: payment.pesapal_order_tracking_id,
        createdAt: payment.created_at,
        tenant: {
          id: payment.tenant_id,
          firstName: payment.first_name,
          lastName: payment.last_name,
          email: payment.tenant_email,
        },
        unit: {
          id: payment.unit_id,
          unitNumber: payment.unit_number,
        },
        property: {
          id: payment.property_id,
          name: payment.property_name,
        }
      }));

      return res.status(200).json({
        data: formattedPayments,
        pagination: {
          limit,
          nextCursor: null,
        }
      });
    }

    if (req.method === 'POST') {
      if (auth.role !== 'landlord') {
        return res.status(403).json({ error: 'Only landlords can record manual payments', details: null });
      }

      const paymentCreateSchema = z.object({
        leaseId: z.string().min(1, 'Lease is required'),
        invoiceId: z.string().min(1).optional(),
        amount: z.coerce.number().positive('Amount must be greater than zero'),
        dueDate: z.string().or(z.date()),
        paymentMethod: z.enum(['cash', 'bank_transfer', 'mobile_money', 'check']).default('cash'),
        paymentType: z.enum(['rent', 'deposit', 'utility', 'maintenance', 'late_fee', 'other']).default('rent'),
        status: z.enum(['pending', 'completed', 'failed', 'cancelled']).default('completed'),
        description: z.string().optional(),
        paidDate: z.string().or(z.date()).optional(),
      });

      const paymentData = paymentCreateSchema.parse(req.body);

      const payment = await createPaymentRecord(sql, {
        leaseId: paymentData.leaseId,
        invoiceId: paymentData.invoiceId,
        amount: paymentData.amount,
        dueDate: new Date(paymentData.dueDate),
        paidDate: paymentData.paidDate ? new Date(paymentData.paidDate) : null,
        paymentMethod: paymentData.paymentMethod,
        paymentType: paymentData.paymentType,
        paymentSource: 'manual',
        status: paymentData.status,
        description: paymentData.description,
        actor: { userId: auth.userId, role: auth.role },
      });

      return res.status(201).json(payment);
    }

    if (req.method === 'DELETE') {
      const paymentIdParam = req.query.id;

      // Validate and extract paymentId
      if (!paymentIdParam || Array.isArray(paymentIdParam)) {
        return res.status(400).json({ error: 'Payment ID is required', details: null });
      }

      const paymentId = paymentIdParam;

      // Use a transaction to prevent race conditions
      await sql.begin(async (tx) => {
        // Verify the payment belongs to a lease owned by this landlord and lock the row
        const [payment] = await tx`
          SELECT p.id, p.status
          FROM public.payments p
          INNER JOIN public.leases l ON p.lease_id = l.id
          INNER JOIN public.units u ON l.unit_id = u.id
          INNER JOIN public.properties pr ON u.property_id = pr.id
          WHERE p.id = ${paymentId} AND pr.owner_id = ${auth.userId}
          FOR UPDATE
        `;

        if (!payment) {
          throw new Error('PAYMENT_NOT_FOUND');
        }

        // Prevent deletion of completed payments
        if (payment.status === 'completed') {
          throw new Error('PAYMENT_COMPLETED');
        }

        // Delete the payment
        await tx`
          DELETE FROM public.payments
          WHERE id = ${paymentId}
        `;
      });

      return res.status(200).json({
        message: 'Payment deleted successfully',
        id: paymentId
      });
    }

    return res.status(405).json({ error: 'Method not allowed', details: null });
  } catch (error: any) {
    console.error('Error processing payment request:', {
      method: req.method,
      paymentId: req.query.id,
      errorMessage: error.message,
      errorCode: error.code,
    });

    if (error.message === 'PAYMENT_NOT_FOUND') {
      return res.status(404).json({ error: 'Payment not found or unauthorized', details: null });
    }

    if (error.message === 'PAYMENT_COMPLETED') {
      return res.status(400).json({
        error: 'Cannot delete completed payment',
        details: 'Completed payments cannot be deleted for audit purposes'
      });
    }

    if (error instanceof InvoicePaymentError) {
      return res.status(invoicePaymentHttpStatus(error)).json({ error: error.message, code: error.code });
    }

    if (error instanceof z.ZodError) {
      res.status(400).json({ error: 'Invalid input', details: error.errors });
    } else {
      res.status(500).json({ error: 'Failed to process request', details: null });
    }
  } finally {
    await sql.end();
  }
});
