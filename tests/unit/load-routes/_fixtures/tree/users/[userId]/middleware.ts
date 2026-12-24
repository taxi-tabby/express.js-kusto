import { NextFunction, Request, Response } from 'express';

export default [
    (req: Request, res: Response, next: NextFunction) => {
        res.locals.trace.push(`users-id ${req.params.userId}`);
        next();
    },
    (_err: unknown, _req: Request, res: Response, _next: NextFunction) => {
        res.status(500).json({ handledBy: 'users-id' });
    },
];
